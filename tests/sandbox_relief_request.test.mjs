import assert from "node:assert/strict";
import fs from "node:fs";

let networkCalls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  networkCalls++;
  throw new Error("Сетевые запросы в тесте запрещены");
};

const Q = await import("../src/quick_battle.js");
const D = await import("../src/sandbox_deployment.js");
const { distanceMeters, offsetMeters } = await import("../src/mgrs.js");
const { planManeuverRoute } = await import("../src/maneuver_modes.js");

const load = (p) => JSON.parse(fs.readFileSync(new URL(p, import.meta.url), "utf8"));
const theater = load("../data/theater_regions_soil.json").theaterBounds;
const cfg = load("../data/sandbox_deployment.json").reliefRequest;

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}
function build(axis = null) {
  return Q.buildSandboxScenario(Q.createDefaultSandboxSetup({
    ...(axis ? { contactAxis: axis } : {}),
    sides: { zsu: { task: { type: "defense" }, control: "human" }, rf: { task: { type: "attack" }, control: "ai" } },
  }));
}
const FAR = [{ lat: 48.20, lon: 37.30 }, { lat: 48.26, lon: 37.30 }];
const coverage = (v) => v.warnings.filter((w) => w.code === "strip_out_of_coverage");
const square = (c, m) => ({
  polygon: [offsetMeters(c, -m, -m), offsetMeters(c, m, -m), offsetMeters(c, m, m), offsetMeters(c, -m, m)],
});
const stored = (zsu, rf) => ({ deployment: { sides: { zsu: { zone: zsu }, rf: { zone: rf } } } });

await test("Покрытие карты определяется границами театра боевых действий", () => {
  const inside = D.validateContactAxis(FAR);
  assert.equal(inside.ok, true);
  assert.deepEqual(coverage(inside), []);
  assert.deepEqual(inside.coverageBounds, {
    latMin: theater.latMin, latMax: theater.latMax, lonMin: theater.lonMin, lonMax: theater.lonMax,
  });
  const cases = [
    [[{ lat: theater.latMin - 0.025, lon: 37.3 }, { lat: theater.latMin + 0.025, lon: 37.3 }], ["zsu", "rf"]],
    [[{ lat: theater.latMax - 0.025, lon: 37.3 }, { lat: theater.latMax + 0.025, lon: 37.3 }], ["zsu", "rf"]],
    [[{ lat: 48.2, lon: theater.lonMin }, { lat: 48.25, lon: theater.lonMin }], ["zsu"]],
    [[{ lat: 48.2, lon: theater.lonMax }, { lat: 48.25, lon: theater.lonMax }], ["rf"]],
  ];
  for (const [axis, sides] of cases) {
    const v = D.validateContactAxis(axis);
    assert.deepEqual(coverage(v).map((w) => w.side), sides);
    for (const w of coverage(v)) {
      assert.ok(w.reasonRu.includes(w.side === "zsu" ? "ЗСУ (синие)" : "ЗСУ (тёмно-синие)"), w.reasonRu);
      assert.match(w.reasonRu, /театра боевых действий/);
    }
  }
});

await test("Отсутствие локального рельефа сообщается отдельно как информация", () => {
  const v = D.validateContactAxis(FAR);
  assert.deepEqual(v.infos.map((i) => i.side), ["zsu", "rf"]);
  for (const i of v.infos) {
    assert.equal(i.code, "relief_online_required");
    assert.equal(i.level, "info");
    assert.match(i.reasonRu, /Рельеф для полосы.*будет подгружен онлайн/);
  }
  assert.equal(v.warnings.some((w) => w.code === "relief_online_required"), false);

  const local = D.validateContactAxis([{ lat: 50.585, lon: 30.235 }, { lat: 50.586, lon: 30.235 }], {
    depthM: 1, distanceFromContactAxisM: 0,
  });
  assert.deepEqual(local.infos, []);
  assert.deepEqual(D.validateContactAxis([]).infos, []);

  const c = { lat: 50.586, lon: 30.242 };
  const req = D.getSandboxReliefRequest(stored(square(c, 100), square(offsetMeters(c, 300, 0), 100)));
  assert.equal(req.onlineRequired, false);
  assert.equal(req.roads.onlineRequired, false);
  assert.deepEqual(req.infos, []);
  assert.equal(req.estimatedBytes.total, 0);

  const mixed = D.getSandboxReliefRequest(stored(square(c, 100), square(FAR[0], 100)));
  assert.deepEqual(mixed.infos.map((i) => i.side), ["rf"]);
  assert.equal(mixed.onlineRequired, true);
});

await test("Запрос объединяет полосы обеих сторон и добавляет только заданный запас", () => {
  assert.equal(Q.getSandboxReliefRequest, D.getSandboxReliefRequest);
  assert.equal(D.getSandboxReliefRequest(null), null);
  for (const sc of [build(), build(FAR)]) {
    const before = structuredClone(sc);
    const req = D.getSandboxReliefRequest(sc);
    assert.deepEqual(sc, before);
    assert.deepEqual(D.getSandboxReliefRequest(sc), req);
    const pts = ["zsu", "rf"].flatMap((s) => D.deploymentZone(sc, s).polygon);
    const minLat = Math.min(...pts.map((p) => p.lat)), maxLat = Math.max(...pts.map((p) => p.lat));
    const minLon = Math.min(...pts.map((p) => p.lon)), maxLon = Math.max(...pts.map((p) => p.lon));
    const b = req.bbox;
    const midLat = (minLat + maxLat) / 2, midLon = (minLon + maxLon) / 2;
    const margins = [
      distanceMeters({ lat: b.latMin, lon: midLon }, { lat: minLat, lon: midLon }),
      distanceMeters({ lat: b.latMax, lon: midLon }, { lat: maxLat, lon: midLon }),
      distanceMeters({ lat: midLat, lon: b.lonMin }, { lat: midLat, lon: minLon }),
      distanceMeters({ lat: midLat, lon: b.lonMax }, { lat: midLat, lon: maxLon }),
    ];
    for (const m of margins) assert.ok(m >= cfg.marginM - 2 && m <= cfg.marginM + 15, "запас " + m);
    for (const p of pts) assert.ok(p.lat >= b.latMin && p.lat <= b.latMax && p.lon >= b.lonMin && p.lon <= b.lonMax);
    assert.ok(req.resolutionM >= cfg.resolutionM);
    assert.equal(req.resolutionM % cfg.resolutionM, 0);
    assert.equal(req.sampleCount, req.cols * req.rows);
    assert.ok(req.sampleCount <= cfg.maxSamples);
    assert.ok((req.cols - 1) * req.resolutionM >= req.widthM - 1);
    assert.ok((req.rows - 1) * req.resolutionM >= req.heightM - 1);
    assert.deepEqual(req.roads.bbox, b);
  }

  const a = { lat: 48.2, lon: 37.3 };
  const small = D.getSandboxReliefRequest(stored(square(a, 100), square(offsetMeters(a, 500, 0), 100)));
  assert.equal(small.resolutionM, cfg.resolutionM);
  const big = D.getSandboxReliefRequest(stored(square(a, 100), square({ lat: 48.8, lon: 38.2 }, 100)));
  assert.ok(big.resolutionM > small.resolutionM);
  assert.ok(big.sampleCount <= cfg.maxSamples);
  assert.equal(cfg.tag, "допущение");
  assert.equal(cfg.roads.tag, "допущение");
});

await test("Слой дорог ограничен автомобильными дорогами и нужными тегами", async () => {
  const req = D.getSandboxReliefRequest(build(FAR));
  assert.equal(req.roads.providerId, "osm_overpass");
  assert.deepEqual(req.roads.highways, Object.keys(cfg.roads.classes));
  for (const h of ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "track"]) {
    assert.ok(req.roads.highways.includes(h), h);
  }
  for (const h of ["footway", "path", "cycleway", "steps"]) assert.equal(req.roads.highways.includes(h), false);
  assert.deepEqual(req.roads.tags, ["highway", "surface", "bridge", "lanes"]);
  assert.equal(req.roads.geometryOnly, true);

  const b = req.bbox;
  const line = [{ lat: 48.23, lon: 37.29 }, { lat: 48.23, lon: 37.31 }];
  const way = (id, tags, geometry = line) => ({ type: "way", id, tags, geometry });
  const payload = { elements: [
    way(1, { highway: "primary", name: "Улица", bridge: "yes", lanes: "3" }),
    way(2, { highway: "primary", surface: "dirt" }),
    way(3, { highway: "track" }),
    way(4, { highway: "secondary", surface: "gravel", bridge: "no" }),
    way(5, { highway: "footway" }),
    way(1, { highway: "primary" }),
    way(6, { highway: "tertiary" }, [
      { lat: 48.21, lon: b.lonMin - 0.1 }, { lat: 48.21, lon: 37.3 },
      { lat: 48.21, lon: b.lonMax + 0.1 }, { lat: 48.22, lon: b.lonMax + 0.1 },
      { lat: 48.22, lon: 37.3 },
    ]),
    way(7, { highway: "tertiary" }, [{ lat: 40, lon: 30 }, { lat: 40, lon: 31 }]),
  ] };
  const mockFetcher = async () => payload;
  const segments = Q.buildSandboxRoadSegments(await mockFetcher(), req);
  assert.equal(segments.length, 6);
  assert.deepEqual(segments.slice(0, 4).map((s) => s.surface), ["asphalt", "dirt_road", "dirt_road", "gravel"]);
  assert.equal(segments[0].bridge, true);
  assert.equal(segments[0].widthM, 3 * cfg.roads.laneWidthM);
  assert.equal(segments[3].bridge, undefined);
  assert.equal(JSON.stringify(segments).includes("Улица"), false);
  for (const s of segments) for (const p of s.points) {
    assert.ok(p.lat >= b.latMin && p.lat <= b.latMax && p.lon >= b.lonMin && p.lon <= b.lonMax);
  }
  assert.deepEqual(D.buildSandboxRoadSegments(null, req), []);

  const unit = { id: "truck", side: "zsu", position: line[0], profileId: "ural_4320", mobilityClass: "wheeled" };
  const env = { groundState: "dry", elevationAt: () => 100, cellM: 20 };
  const paved = planManeuverRoute(unit, line[1], "contact", { ...env, roadSegments: [segments[0]] });
  const dirt = planManeuverRoute(unit, line[1], "contact", { ...env, roadSegments: [segments[2]] });
  const bare = planManeuverRoute(unit, line[1], "contact", env);
  assert.equal(paved.found, true);
  assert.ok(paved.segments.some((s) => ["asphalt", "paved"].includes(s.surface)), JSON.stringify(paved.segments.map((s) => s.surface)));
  assert.ok(dirt.segments.some((s) => s.surface === "dirt_road"), JSON.stringify(dirt.segments.map((s) => s.surface)));
  assert.ok(paved.etaMinutes < dirt.etaMinutes, paved.etaMinutes + " / " + dirt.etaMinutes);
  assert.ok(paved.etaMinutes < bare.etaMinutes, paved.etaMinutes + " / " + bare.etaMinutes);
});

globalThis.fetch = originalFetch;
await test("Тесты не обращаются к сети", () => assert.equal(networkCalls, 0));

console.log("Итого: " + passed + " PASS, " + failed + " FAIL");
if (failed) process.exit(1);
