// Универсальность модулей личного состава и морали: нет привязки к зоне 36 / северному полушарию,
// нет сценарных триггеров. Проверяются зона 33 (Берлин), зона 18 (Нью-Йорк),
// южное полушарие: зона 56 (Сидней) и зона 23 (Рио-де-Жанейро).
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";
import * as S from "../src/soldier_model.js";
import * as M from "../src/morale.js";
import * as P from "../src/sandbox_personnel.js";
import { createAoGridFrame, toAoGrid } from "../src/terrain_dem.js";
import { toUtm, offsetMeters, distanceMeters, latLonToUtm } from "../src/mgrs.js";

const PLACES = [
  { name: "zone 33 Berlin", lat: 52.52, lon: 13.405, zone: 33, hemisphere: "N" },
  { name: "zone 18 New York", lat: 40.71, lon: -74.006, zone: 18, hemisphere: "N" },
  { name: "zone 56 Sydney (south)", lat: -33.8688, lon: 151.2093, zone: 56, hemisphere: "S" },
  { name: "zone 23 Rio de Janeiro (south)", lat: -22.9068, lon: -43.1729, zone: 23, hemisphere: "S" },
];

function checkPose(pose, place, label) {
  const u = pose.utm ?? toUtm(pose);
  assertEqual(u.zone, place.zone, label + " zone");
  assertEqual(u.hemisphere ?? (pose.lat < 0 ? "S" : "N"), place.hemisphere, label + " hemisphere");
  assertEqual(pose.lat < 0 ? "S" : "N", place.hemisphere, label + " lat sign");
  assert(String(pose.mgrs).startsWith(String(place.zone)), label + " mgrs zone: " + pose.mgrs);
}

suite("soldier_model: позиции в других зонах и южном полушарии");

for (const place of PLACES) {
  test("createSoldier сохраняет зону и полушарие: " + place.name, () => {
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 5, position: { lat: place.lat, lon: place.lon } });
    checkPose(s.physics.pose, place, "createSoldier");
    assert(distanceMeters(s.physics.pose, { lat: place.lat, lon: place.lon }) < 0.01, "same point");
  });

  test("generatePlatoon / generateBattalion: якорь, расстановка и дистанции: " + place.name, () => {
    const anchor = { lat: place.lat, lon: place.lon };
    const p = S.generatePlatoon({ side: "zsu", seed: 3, anchorMgrs: anchor });
    assert(p.soldiers.length > 5, "platoon size");
    for (const s of p.soldiers) {
      checkPose(s.physics.pose, place, "platoon soldier");
      assert(distanceMeters(s.physics.pose, anchor) < 300, "soldier near anchor");
    }
    // геометрия: расстояния между бойцами совпадают с расстояниями в зоне 36 при том же шаблоне
    const ref = S.generatePlatoon({ side: "zsu", seed: 3, anchorMgrs: "36UUB0129709498" });
    for (let i = 1; i < p.soldiers.length; i++) {
      const d = distanceMeters(p.soldiers[0].physics.pose, p.soldiers[i].physics.pose);
      const dRef = distanceMeters(ref.soldiers[0].physics.pose, ref.soldiers[i].physics.pose);
      assertNear(d, dRef, 0.5, "platoon spacing invariant, i=" + i);
    }
    assertEqual(p.soldiers.map((s) => s.fullName).join("|"), ref.soldiers.map((s) => s.fullName).join("|"), "names independent of area");

    const b = S.generateBattalion({ side: "rf", seed: 4, anchorMgrs: anchor });
    for (const s of b.soldiers) checkPose(s.physics.pose, place, "battalion soldier");
    const east = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 1, position: offsetMeters(anchor, 250, 0) });
    assertNear(distanceMeters(anchor, east.physics.pose), 250, 0.5, "offset east 250 m");
    assert(east.physics.pose.lon > place.lon, "east offset increases longitude");
    const north = offsetMeters(anchor, 0, 400);
    assertNear(distanceMeters(anchor, north), 400, 0.5, "offset north 400 m");
    assert(north.lat > place.lat, "north offset increases latitude");
  });
}

test("плоские { x, y } с зоной самой точки и с сеткой AO", () => {
  const syd = PLACES[2];
  const u = latLonToUtm(syd.lat, syd.lon);
  const s1 = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 2, position: { x: u.eastingM, y: u.northingM, zone: 56, hemisphere: "S" } });
  checkPose(s1.physics.pose, syd, "{x,y,zone,hemisphere}");
  const frame = createAoGridFrame({ lat: syd.lat, lon: syd.lon });
  const g = toAoGrid({ lat: syd.lat, lon: syd.lon }, frame);
  const s2 = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 2, position: { x: g.e, y: g.n }, aoGridFrame: frame });
  checkPose(s2.physics.pose, syd, "{x,y} + frame");
  assert(distanceMeters(s2.physics.pose, { lat: syd.lat, lon: syd.lon }) < 0.01, "{x,y} frame point");
});

test("позиция по умолчанию: без сетки — из данных, с сеткой AO — центр сетки", () => {
  const d = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 2 });
  assert(distanceMeters(d.physics.pose, "36UUB0129709498") < 1.5, "legacy default kept for compatibility (from data)");
  for (const place of PLACES) {
    const frame = createAoGridFrame({ lat: place.lat, lon: place.lon });
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 2, aoGridFrame: frame });
    checkPose(s.physics.pose, place, "default by frame");
    assert(distanceMeters(s.physics.pose, { lat: place.lat, lon: place.lon }) < 0.01, "default at frame center");
    const p = S.generatePlatoon({ side: "rf", seed: 8, aoGridFrame: { zone: place.zone, hemisphere: place.hemisphere } });
    for (const x of p.soldiers) checkPose(x.physics.pose, place, "platoon default by zone frame");
    const b = S.generateBattalion({ side: "zsu", seed: 8, aoGridFrame: frame });
    for (const x of b.soldiers) checkPose(x.physics.pose, place, "battalion default by frame");
  }
});

suite("sandbox_personnel: позиции в других зонах и южном полушарии");

for (const place of PLACES) {
  test("generateUnitPersonnel / generateReplacement: " + place.name, () => {
    const anchor = { lat: place.lat, lon: place.lon };
    const frame = createAoGridFrame(anchor);
    const g = P.createPersonnelGenerator({ seed: 21, side: "rf", aoGridFrame: frame });
    const a = g.generateUnitPersonnel({ unitId: "u_" + place.zone, role: "mechanized", echelon: "squad", count: 9, position: anchor });
    assertEqual(a.length, 9);
    for (const s of a) {
      checkPose(s.physics.pose, place, "unit soldier");
      assert(distanceMeters(s.physics.pose, anchor) <= 12, "near anchor");
    }
    for (let i = 1; i < a.length; i++) {
      const d = distanceMeters(a[0].physics.pose, a[i].physics.pose);
      assert(d > 0.5 && d <= 12, "formation spacing " + d);
    }
    const dflt = g.generateUnitPersonnel({ unitId: "d_" + place.zone, role: "mechanized", echelon: "squad", count: 3 });
    for (const s of dflt) checkPose(s.physics.pose, place, "default by generator frame");
    assert(distanceMeters(dflt[0].physics.pose, anchor) < 0.01, "default at frame center");

    const gr = toAoGrid(anchor, frame);
    const xy = g.generateUnitPersonnel({ unitId: "xy_" + place.zone, role: "recon", echelon: "squad", count: 4, position: { x: gr.e + 100, y: gr.n } });
    for (const s of xy) checkPose(s.physics.pose, place, "{x,y} with frame");
    assertNear(distanceMeters(xy[0].physics.pose, anchor), 100, 0.5, "{x,y} 100 m east of center");

    const r = g.generateReplacement({ unitId: "u_" + place.zone, slotId: "u_" + place.zone + "#3", billetId: "rifleman", batch: 1, position: anchor });
    checkPose(r.physics.pose, place, "replacement");
    const rd = g.generateReplacement({ unitId: "u_" + place.zone, slotId: "u_" + place.zone + "#4", billetId: "rifleman", batch: 1 });
    checkPose(rd.physics.pose, place, "replacement default by frame");

    const again = P.createPersonnelGenerator({ seed: 21, side: "rf", aoGridFrame: frame })
      .generateUnitPersonnel({ unitId: "u_" + place.zone, role: "mechanized", echelon: "squad", count: 9, position: anchor });
    assertEqual(JSON.stringify(again), JSON.stringify(a), "deterministic by seed");
  });
}

suite("morale: близость союзников в других зонах и южном полушарии");

function moraleUnits(place, mk) {
  const a = { lat: place.lat, lon: place.lon };
  const near = mk(offsetMeters(a, 200, 0), 0);
  const far = mk(offsetMeters(a, 0, 500), 1);
  const self = mk(a, 2);
  const hq = { id: "hq", side: "zsu", position: mk(offsetMeters(a, -300, 0), 3).position ?? mk(offsetMeters(a, -300, 0), 3) };
  return { self: { id: "self", side: "zsu", ...self }, units: [{ id: "self", side: "zsu", ...self }, { id: "near", side: "zsu", ...near }, { id: "far", side: "zsu", ...far }], hq: [{ id: "hq", side: "zsu", position: hq.position ?? hq }] };
}

for (const place of PLACES) {
  test("географические позиции: " + place.name, () => {
    const a = { lat: place.lat, lon: place.lon };
    const self = { id: "self", side: "zsu", position: a };
    const state = { units: [self, { id: "near", side: "zsu", position: offsetMeters(a, 200, 0) }, { id: "far", side: "zsu", position: offsetMeters(a, 0, 500) }], hq: [{ id: "hq", side: "zsu", position: offsetMeters(a, -300, 0) }] };
    const f = M.assessMoraleFactors(self, state, {});
    assertEqual(f.friends.map((x) => x.id).join(","), "near", "only 200 m friend counted");
    assertNear(f.friends[0].distanceM, 200, 0.5, "friend distance");
    assertEqual(f.nearHq, true, "HQ 300 m away within 800 m");
    const u = toUtm(a);
    assertEqual(u.zone, place.zone);
    assertEqual(u.hemisphere, place.hemisphere);
  });

  test("плоские { x, y } как UTM без зоны, без сетки AO: " + place.name, () => {
    const a = { lat: place.lat, lon: place.lon };
    const ua = latLonToUtm(a.lat, a.lon);
    const un = latLonToUtm(offsetMeters(a, 200, 0).lat, offsetMeters(a, 200, 0).lon);
    const uf = latLonToUtm(offsetMeters(a, 0, 500).lat, offsetMeters(a, 0, 500).lon);
    const self = { id: "self", side: "zsu", position: { x: ua.eastingM, y: ua.northingM } };
    const state = { units: [self,
      { id: "near", side: "zsu", position: { x: un.eastingM, y: un.northingM } },
      { id: "far", side: "zsu", position: { x: uf.eastingM, y: uf.northingM } }] };
    const f = M.assessMoraleFactors(self, state, {});
    assertEqual(f.friends.map((x) => x.id).join(","), "near", "plain xy friends");
    assertNear(f.friends[0].distanceM, 200, 0.5, "plain xy distance");

    // смешанный случай: { x, y } рядом с географической позицией — зона берётся у географической точки
    const mixed = { units: [self, { id: "geo", side: "zsu", position: offsetMeters(a, 200, 0) }] };
    const fm = M.assessMoraleFactors(self, mixed, {});
    assertEqual(fm.friends.length, 1, "mixed xy/geo friend");
    assertNear(fm.friends[0].distanceM, 200, 1, "mixed distance");

    // { x, y } с собственной зоной
    const z = (q) => ({ x: q.eastingM, y: q.northingM, zone: place.zone, hemisphere: place.hemisphere });
    const own = { id: "self", side: "zsu", position: z(ua) };
    const fo = M.assessMoraleFactors(own, { units: [own, { id: "geo", side: "zsu", position: offsetMeters(a, 0, 500) }, { id: "n", side: "zsu", position: z(un) }] }, {});
    assertEqual(fo.friends.map((x) => x.id).join(","), "n", "own zone xy");
  });

  test("плоские { x, y } как локальная сетка AO боя: " + place.name, () => {
    const frame = createAoGridFrame({ lat: place.lat, lon: place.lon });
    const c = toAoGrid({ lat: place.lat, lon: place.lon }, frame);
    const self = { id: "self", side: "zsu", position: { x: c.e, y: c.n } };
    const state = {
      aoGridFrame: frame,
      units: [self,
        { id: "near", side: "zsu", position: { x: c.e + 200, y: c.n } },
        { id: "far", side: "zsu", position: { x: c.e, y: c.n + 500 } },
        { id: "geo", side: "rf", position: { lat: place.lat, lon: place.lon } }],
      hq: [{ id: "hq", side: "zsu", position: offsetMeters({ lat: place.lat, lon: place.lon }, 0, -700) }],
    };
    const f = M.assessMoraleFactors(self, state, {});
    assertEqual(f.friends.map((x) => x.id).join(","), "near", "frame friends");
    assertNear(f.friends[0].distanceM, 200, 0.5, "frame distance");
    assertEqual(f.nearHq, true, "HQ via geographic position in frame");
    // та же сетка, переданная через context
    const f2 = M.assessMoraleFactors(self, { ...state, aoGridFrame: undefined }, { aoGridFrame: { lat: place.lat, lon: place.lon } });
    assertEqual(f2.friends.map((x) => x.id).join(","), "near", "context frame");
  });
}

test("обновление морали работает в южном полушарии так же, как в зоне 36", () => {
  const run = (a) => {
    const mk = (id, pos, extra = {}) => ({ id, side: "zsu", position: pos, morale: 100, suppression: 0, ...extra });
    const state = { turn: 2, units: [mk("s", a, { underFireThisTurn: true, suppression: 70 }), mk("n", offsetMeters(a, 150, 0))] };
    M.updateMorale(state, {});
    return state.units.map((u) => [u.morale, u.moraleState, (u.moraleFactors?.friendsNearby ?? null)]);
  };
  const ref = run("36UUB0129709498");
  for (const place of PLACES) assertEqual(JSON.stringify(run({ lat: place.lat, lon: place.lon })), JSON.stringify(ref), "same morale outcome in " + place.name);
});

suite("аудит исходников");

const randomNeedle = "Math." + "random(";
const forbiddenNeedle = String.fromCharCode(0x0411, 0x0420, 0x041e);
test("в модулях нет зоны 36, 36UUB и Math.random", () => {
  for (const f of ["soldier_model.js", "morale.js", "sandbox_personnel.js"]) {
    const src = readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
    assert(!/36UUB/.test(src), f + " contains 36UUB");
    assert(!/zone:\s*36\b/.test(src), f + " hardcodes zone 36");
    assert(!src.includes(randomNeedle), f + " uses " + randomNeedle);
    assert(!src.includes(forbiddenNeedle), f + " uses forbidden abbreviation");
  }
});

const sum = summarize();
for (const r of sum.results) console.log((r.ok ? "PASS" : "FAIL") + " [" + r.suite + "] " + r.name + (r.ok ? "" : "\n  " + r.error));
console.log(sum.passed + "/" + sum.total + " passed");
if (sum.failed) process.exit(1);
