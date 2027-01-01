// tests/fastest_route.test.mjs — честное планирование маршрутов по минимальному времени,
// дорожный граф, 4 режима, сегменты со стилями, ETA, разбивка по покрытиям, распутица, детерминизм.
import { suite, test, assert, summarize } from "./harness.mjs";
import {
  findPath,
  planFastestRoute,
  ROUTE_MODES,
  ROUTE_MODE_IDS,
  ROUTE_SURFACE_STYLES,
  SURFACE_BREAKDOWN_LABELS_RU,
  normalizeRouteMode,
  formatRouteBreakdown,
  computeRouteEta,
} from "../src/mgrs_pathfinding.js";
import { latLonToUtm, utmToLatLon } from "../src/mgrs.js";
import { styleForSegment } from "../src/fastest_route.js";
import { buildAreaZonesFromOsm, buildOverpassAreasClause, isWetlandClass, coverGridToZones } from "../src/battle_terrain_areas.js";
import { createBattleTerrainEnv } from "../src/battle_terrain_online.js";
import { createMgrsMapLayer } from "../ui/mgrs_map_layer.js";

const O = latLonToUtm(50.6, 30.2);
const ZONE = O.zone;
const HEMI = O.hemisphere ?? "N";

function P(e, n) {
  const ll = utmToLatLon(ZONE, HEMI, O.eastingM + e, O.northingM + n);
  return { lat: ll.lat, lon: ll.lon };
}

function XY(p) {
  const u = latLonToUtm(p.lat, p.lon, { zone: ZONE });
  return [u.eastingM - O.eastingM, u.northingM - O.northingM];
}

function pointToSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function minDistToPolyline(pt, lineXY) {
  const [px, py] = XY(pt);
  let best = Infinity;
  for (let i = 0; i + 1 < lineXY.length; i++) {
    const d = pointToSegDist(px, py, lineXY[i][0], lineXY[i][1], lineXY[i + 1][0], lineXY[i + 1][1]);
    if (d < best) best = d;
  }
  return best;
}

function rectPoly(x0, y0, x1, y1) {
  return [P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1)];
}

// Сцена: старт (0,0), цель (600,0).
// Болото перекрывает прямой путь: x in [100..500], y in [-120..120].
// Асфальтовая объездная дорога (длина ~1600 м) идёт в обход болота на север через y = 500.
const START = P(0, 0);
const GOAL = P(600, 0);
const SWAMP_ZONE = { id: "swamp_1", kind: "wetland", polygon: rectPoly(100, -900, 500, 880) };
const ASPHALT_DETOUR_XY = [
  [0, 0], [0, 500], [150, 950], [450, 950], [600, 500], [600, 0],
];
const ASPHALT_DETOUR = [{
  points: ASPHALT_DETOUR_XY.map(([x, y]) => P(x, y)),
  surface: "asphalt",
  widthM: 8,
  highway: "secondary",
}];

suite("fastest_route: swamp vs asphalt, mover types, modes, segments, ETA & breakdown");
  test("1. Swamp vs asphalt: long asphalt detour wins over short swamp crossing for wheeled vehicle", () => {
    const rSwamp = planFastestRoute({
      start: START, goal: GOAL, profileId: "btr80",
      roadSegments: ASPHALT_DETOUR,
      wetlands: [SWAMP_ZONE],
      routeMode: "fastest",
    });
    assert(rSwamp.found, "route with swamp must be found");
    const roadLen = rSwamp.segments.filter((s) => s.kind === "road").reduce((a, s) => a + s.lengthM, 0);
    assert(roadLen > 1200, "wheeled vehicle must take long asphalt detour around swamp, got roadLen=" + roadLen);
    assert(rSwamp.totalDistanceM > 1200, "detour is longer than direct 600 m crossing");

    // Прямой путь через болото вручную занял бы намного больше времени
    const rDirectSwamp = planFastestRoute({
      start: START, goal: GOAL, profileId: "btr80",
      roadSegments: ASPHALT_DETOUR,
      wetlands: [SWAMP_ZONE],
      routeMode: "manual",
      legMode: "straight",
    });
    assert(rSwamp.totalTimeS < rDirectSwamp.totalTimeS * 0.5,
      "asphalt detour time (" + rSwamp.totalTimeS + "s) must be much faster than swamp crossing (" + rDirectSwamp.totalTimeS + "s)");
  });

  test("2. Without swamp (dry open field), short direct crossing wins over long asphalt detour", () => {
    const rDry = planFastestRoute({
      start: START, goal: GOAL, profileId: "btr80",
      roadSegments: ASPHALT_DETOUR,
      wetlands: [],
      routeMode: "fastest",
    });
    assert(rDry.found, "route without swamp must be found");
    assert(rDry.totalDistanceM < 750, "without swamp, direct ~600m crossing wins over 1600m detour, got " + rDry.totalDistanceM);
  });

  test("3. Per-mover differences: foot vs wheeled vs tracked on swamp & road", () => {
    const common = { start: START, goal: GOAL, roadSegments: ASPHALT_DETOUR, wetlands: [SWAMP_ZONE], routeMode: "fastest" };
    const rFoot = planFastestRoute({ ...common, profileId: "soldier" });
    const rWheel = planFastestRoute({ ...common, profileId: "btr80" });
    const rTrack = planFastestRoute({ ...common, profileId: "bmp2" });

    assert(rFoot.found && rWheel.found && rTrack.found, "all three movers must find routes");
    assert(rFoot.moverClass === "infantry", "soldier moverClass");
    assert(rWheel.moverClass === "wheeled", "btr80 moverClass");
    assert(rTrack.moverClass === "tracked", "bmp2 moverClass");

    // Колёсная техника на асфальте быстрее гусеничной, а обе быстрее пехоты
    assert(rWheel.totalTimeS < rTrack.totalTimeS, "wheeled faster on asphalt than tracked: " + rWheel.totalTimeS + " vs " + rTrack.totalTimeS);
    assert(rTrack.totalTimeS < rFoot.totalTimeS, "tracked faster than foot: " + rTrack.totalTimeS + " vs " + rFoot.totalTimeS);

    // Прямой проход через болото: гусеничная техника быстрее колёсной
    const wSwamp = planFastestRoute({ ...common, profileId: "btr80", routeMode: "manual", legMode: "straight" });
    const tSwamp = planFastestRoute({ ...common, profileId: "bmp2", routeMode: "manual", legMode: "straight" });
    assert(tSwamp.totalTimeS < wSwamp.totalTimeS, "tracked faster than wheeled in swamp: " + tSwamp.totalTimeS + " vs " + wSwamp.totalTimeS);
  });

  test("4. Road polyline following: road segment points stay within 1 m of actual road geometry", () => {
    const curvedXY = [
      [0, 20], [120, 65], [240, 120], [380, 95], [500, 40], [600, 15],
    ];
    const curvedRoad = [{
      points: curvedXY.map(([x, y]) => P(x, y)),
      surface: "asphalt",
      widthM: 8,
    }];
    const res = planFastestRoute({
      start: P(0, 0), goal: P(600, 0), profileId: "btr80",
      roadSegments: curvedRoad,
      routeMode: "roads_only",
    });
    assert(res.found, "curved roads_only route found");
    const roadSegs = res.segments.filter((s) => s.kind === "road");
    assert(roadSegs.length >= 1, "must have road segment");
    let maxDev = 0;
    for (const seg of roadSegs) {
      for (const pt of seg.points) {
        const d = minDistToPolyline(pt, curvedXY);
        if (d > maxDev) maxDev = d;
      }
    }
    assert(maxDev <= 1.0, "every point on road segment must be within 1 m of road polyline, got maxDev=" + maxDev.toFixed(3));
    assert(roadSegs[0].points.length >= 5, "road segment must preserve intermediate polyline vertices, got " + roadSegs[0].points.length);
  });

  test("5. All 4 route modes (exact Russian and Ukrainian labels & distinct behaviours)", () => {
    assert(ROUTE_MODE_IDS.length === 4, "4 route modes");
    assert(ROUTE_MODES.fastest.labelUk === "Найшвидший", "fastest label");
    assert(ROUTE_MODES.fastest.label === "Быстрейший", "fastest Russian label");
    assert(ROUTE_MODES.roads_only.labelUk === "Тільки дорогами", "roads_only label");
    assert(ROUTE_MODES.roads_only.label === "Только по дорогам", "roads_only Russian label");
    assert(ROUTE_MODES.cross_country.labelUk === "Пересіченою місцевістю", "cross_country label");
    assert(ROUTE_MODES.cross_country.label === "По пересечённой местности", "cross_country Russian label");
    assert(ROUTE_MODES.manual.labelUk === "Вручну", "manual label");
    assert(ROUTE_MODES.manual.label === "Вручную", "manual Russian label");

    // Параллельная асфальтовая дорога в 30 м севернее прямой
    const nearRoad = [{ points: [P(-20, 30), P(300, 30), P(620, 30)], surface: "asphalt", widthM: 8 }];

    const rFast = findPath({ start: P(0, 0), goal: P(600, 0), profileId: "btr80", roadSegments: nearRoad, routeMode: "fastest" });
    const rRoads = findPath({ start: P(0, 0), goal: P(600, 0), profileId: "btr80", roadSegments: nearRoad, routeMode: "roads_only" });
    const rOff = findPath({ start: P(0, 0), goal: P(600, 0), profileId: "btr80", roadSegments: nearRoad, routeMode: "cross_country" });
    const rManAuto = findPath({
      start: P(0, 0), waypoints: [P(300, -100)], goal: P(600, 0),
      profileId: "btr80", roadSegments: nearRoad, routeMode: "manual", legMode: "fastest",
    });
    const rManStraight = findPath({
      start: P(0, 0), waypoints: [P(300, -100)], goal: P(600, 0),
      profileId: "btr80", roadSegments: nearRoad, routeMode: "manual", legMode: "straight",
    });

    assert(rFast.found && rRoads.found && rOff.found && rManAuto.found && rManStraight.found, "all modes found");
    assert(rFast.routeModeLabel === "Быстрейший", "rFast label");
    assert(rRoads.routeModeLabel === "Только по дорогам", "rRoads label");
    assert(rOff.routeModeLabel === "По пересечённой местности", "rOff label");
    assert(rManAuto.routeModeLabel === "Вручную", "rManAuto label");

    const roadFrac = (r) => r.segments.filter((s) => s.kind === "road").reduce((a, s) => a + s.lengthM, 0) / Math.max(1, r.totalDistanceM);
    assert(roadFrac(rFast) > 0.7, "fastest uses asphalt road");
    assert(roadFrac(rRoads) > 0.7, "roads_only uses road network");
    assert(roadFrac(rOff) < 0.1, "cross_country avoids road, got roadFrac=" + roadFrac(rOff));

    // Manual passes through user waypoint (300, -100)
    const minDistToWp = Math.min(...rManStraight.waypoints.map((w) => {
      const [x, y] = XY(w);
      return Math.hypot(x - 300, y + 100);
    }));
    assert(minDistToWp < 2, "manual route must pass through player waypoint, dist=" + minDistToWp);
  });

  test("6. Segment split, styling metadata, ETA and Russian breakdown string", () => {
    const multiRoads = [
      { points: [P(0, 0), P(2000, 0)], surface: "asphalt", widthM: 8 },
      { points: [P(2000, 0), P(3100, 0)], surface: "dirt_road", widthM: 5 },
    ];
    const res = planFastestRoute({
      start: P(0, 0), goal: P(3500, 0), profileId: "btr80",
      roadSegments: multiRoads,
      routeMode: "fastest",
      turnDurationMin: 10,
    });
    assert(res.found, "multi-surface route found");
    const kinds = res.segments.map((s) => s.kind);
    const surfaces = res.segments.map((s) => s.surface);
    assert(surfaces.includes("asphalt") && surfaces.includes("dirt_road") && surfaces.includes("open_field"),
      "must split into asphalt, dirt_road, open_field; got " + surfaces.join(","));

    for (const seg of res.segments) {
      assert(Array.isArray(seg.points) && seg.points.length >= 2, "segment has points");
      assert(seg.lengthM > 0 && seg.timeS > 0 && seg.durationMin > 0, "segment has lengthM, timeS, durationMin");
      if (seg.kind === "road") {
        assert(seg.style.dashed === false && seg.style.lineDash.length === 0, "road segment must be solid");
        assert(seg.style.color === ROUTE_SURFACE_STYLES[seg.surface].color, "road segment coloured by surface");
      } else {
        assert(seg.style.dashed === true && seg.style.lineDash.length >= 2, "cross-country segment must be dashed");
      }
    }

    assert(res.eta && res.eta.turns >= 1 && res.eta.minutes > 0 && res.eta.turnDurationMin === 10, "ETA populated");
    assert(res.breakdownRu.includes("асфальт") && res.breakdownRu.includes("грунтовка") && res.breakdownRu.includes("поле"),
      "breakdownRu must contain асфальт, грунтовка, поле; got: " + res.breakdownRu);
    assert(res.breakdownRu.includes(" · ") && res.breakdownRu.includes(",") && res.breakdownRu.includes("км"),
      "breakdownRu format with comma km and middle dot: " + res.breakdownRu);
  });

  test("7. Weather mud slows off-road legs significantly", () => {
    const baseReq = { start: P(0, 0), goal: P(1000, 0), profileId: "btr80", routeMode: "cross_country" };
    const rDry = planFastestRoute({ ...baseReq, weather: { ground: "dry" } });
    const rMud = planFastestRoute({ ...baseReq, weather: { ground: "mud" } });
    assert(rDry.found && rMud.found, "both dry and mud routes found");
    assert(rDry.groundState === "dry" && rMud.groundState === "mud", "groundState resolved");
    assert(rMud.totalTimeS > rDry.totalTimeS * 2.0,
      "mud must slow wheeled off-road by >2x: dry=" + rDry.totalTimeS + "s, mud=" + rMud.totalTimeS + "s");
  });

  test("8. Wetland OSM + raster integration in battle_terrain_areas & battle_terrain_online", () => {
    const bbox = { latMin: 50.59, latMax: 50.61, lonMin: 30.19, lonMax: 30.22 };
    const clause = buildOverpassAreasClause(bbox);
    assert(clause.includes('natural"="wetland"'), "Overpass clause includes natural=wetland");
    assert(isWetlandClass(90) && isWetlandClass(28) && !isWetlandClass(1) && !isWetlandClass(15), "wetland raster class predicate");

    const osmPayload = {
      elements: [{
        type: "way", id: 901,
        tags: { natural: "wetland" },
        geometry: [
          { lat: 50.595, lon: 30.195 }, { lat: 50.595, lon: 30.205 },
          { lat: 50.605, lon: 30.205 }, { lat: 50.605, lon: 30.195 },
          { lat: 50.595, lon: 30.195 },
        ],
      }],
    };
    const zones = buildAreaZonesFromOsm(osmPayload, { bbox });
    assert(zones.length === 1 && zones[0].kind === "wetland", "OSM natural=wetland converted to wetland zone");

    const rasterZones = coverGridToZones(new Uint8Array([0, 90, 0, 90]), 2, 2, bbox);
    assert(rasterZones.some((z) => z.kind === "wetland"), "raster class 90 converted to wetland zone");

    const env = createBattleTerrainEnv({
      bbox,
      areas: { source: "online_network", method: "overpass_areas", zones },
    });
    assert(Array.isArray(env.wetlands) && env.wetlands.length === 1, "env.wetlands exposed");
    assert(env.surfaceAt(50.6, 30.2) === "wetland", "env.surfaceAt returns wetland inside swamp");
  });

  test("9. Map layer draws styled road (solid) & cross-country (dashed) segments and breakdown badge", () => {
    const ops = [];
    const ctx = {
      save() {}, restore() {}, setTransform() {}, translate() {}, rotate() {}, scale() {},
      beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, rect() {}, clip() {}, closePath() {},
      fill() {}, fillRect() {}, strokeRect() {}, clearRect() {}, fillText() {}, strokeText() {},
      measureText: (s) => ({ width: String(s).length * 6 }),
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
      quadraticCurveTo() {}, bezierCurveTo() {}, ellipse() {},
      setLineDash(d) { this._dash = [...d]; },
      stroke() { ops.push({ color: this.strokeStyle, dash: [...(this._dash || [])], lw: this.lineWidth }); },
      _dash: [], strokeStyle: "", fillStyle: "", lineWidth: 1, font: "", textBaseline: "", textAlign: "", lineJoin: "", lineCap: "", globalAlpha: 1,
    };
    const canvas = { width: 800, height: 600, getContext: () => ctx };
    const layer = createMgrsMapLayer(canvas, { width: 800, height: 600, center: { lat: 50.6, lon: 30.2 } });
    const res = planFastestRoute({
      start: P(0, 0), goal: P(1200, 0), profileId: "btr80",
      roadSegments: [{ points: [P(0, 0), P(800, 0)], surface: "asphalt", widthM: 8 }],
      routeMode: "fastest",
    });
    layer.setActiveRoute(res);
    const hasSolidAsphalt = ops.some((o) => o.color === ROUTE_SURFACE_STYLES.asphalt.color && o.dash.length === 0);
    const hasDashedField = ops.some((o) => o.color === ROUTE_SURFACE_STYLES.open_field.color && o.dash.length >= 2);
    assert(hasSolidAsphalt, "map layer must stroke asphalt road segment solid with surface color");
    assert(hasDashedField, "map layer must stroke off-road segment dashed");
  });

  test("10b. Tactical avoidRoads + preferCover avoids open road and uses cover", () => {
    const openRoad = [{ points: [P(-20, 0), P(320, 0)], surface: "asphalt", widthM: 8 }];
    const coverStrip = [{ polygon: [P(-10, 15), P(310, 15), P(310, 55), P(-10, 55)] }];
    const rAvoid = planFastestRoute({
      start: P(0, 0), goal: P(300, 0), profileId: "btr80",
      roadSegments: openRoad, coverAreas: coverStrip,
      avoidRoads: true, preferCover: true, routeMode: "fastest",
    });
    assert(rAvoid.found, "avoidRoads route found");
    const roadLen = rAvoid.segments.filter((s) => s.kind === "road").reduce((a, s) => a + s.lengthM, 0);
    assert(roadLen / Math.max(1, rAvoid.totalDistanceM) < 0.25,
      "attacker near contact must avoid open road, got roadFrac=" + (roadLen / rAvoid.totalDistanceM).toFixed(2));
    assert(rAvoid.coverFraction > 0.3, "attacker near contact uses cover, got coverFraction=" + rAvoid.coverFraction.toFixed(2));
  });

  test("10. Determinism: repeated calls return identical results", () => {
    const req = {
      start: START, goal: GOAL, profileId: "btr80",
      roadSegments: ASPHALT_DETOUR, wetlands: [SWAMP_ZONE],
      weather: { ground: "wet" }, routeMode: "fastest",
    };
    const a = planFastestRoute(req);
    const b = planFastestRoute(req);
    assert(JSON.stringify(a) === JSON.stringify(b), "planFastestRoute must be bit-identical deterministic");
  });
  test("11. Russian route labels and *Ru fields contain no Ukrainian-only letters", () => {
    const expected = {
      asphalt: "асфальт", gravel: "гравий", dirt_road: "грунтовка", open_field: "поле",
      forest: "лес", urban_light: "застройка", wetland: "болото",
    };
    for (const [key, label] of Object.entries(expected)) {
      assert(SURFACE_BREAKDOWN_LABELS_RU[key] === label, key + " Russian surface label");
    }
    const allSurfaces = formatRouteBreakdown(Object.keys(expected).map((surface) => ({
      kind: ROUTE_SURFACE_STYLES[surface].kind, surface, lengthM: 100, timeS: 10,
    })));
    const ukrainian = /[ґєіїҐЄІЇ]/;
    let checked = 0;
    const visit = (value, where, russian = false) => {
      if (typeof value === "string") {
        if (russian) {
          checked++;
          assert(!ukrainian.test(value), where + " must be Russian; got: " + value);
        }
        return;
      }
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key === "SURFACE_BREAKDOWN_LABELS_RU" || /Ru$/.test(key)) visit(child, where + "." + key, true);
        else visit(child, where + "." + key, russian);
      }
    };
    visit({ ROUTE_MODES, SURFACE_BREAKDOWN_LABELS_RU, allSurfaces, eta: computeRouteEta(120), emptyEta: computeRouteEta(0) }, "data");

    const texts = [];
    const ctx = {
      save() {}, restore() {}, setTransform() {}, translate() {}, rotate() {}, scale() {},
      beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, rect() {}, clip() {}, closePath() {},
      fill() {}, fillRect() {}, strokeRect() {}, clearRect() {},
      fillText(t) { texts.push(String(t)); }, strokeText(t) { texts.push(String(t)); },
      measureText: (t) => ({ width: String(t).length * 6 }),
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
      quadraticCurveTo() {}, bezierCurveTo() {}, ellipse() {}, setLineDash() {}, stroke() {},
      strokeStyle: "", fillStyle: "", lineWidth: 1, globalAlpha: 1,
    };
    const layer = createMgrsMapLayer({ width: 800, height: 600, getContext: () => ctx }, { width: 800, height: 600, center: { lat: 50.6, lon: 30.2 } });
    for (const id of ROUTE_MODE_IDS) {
      const mode = ROUTE_MODES[id];
      assert(!ukrainian.test(mode.label), id + " label must be Russian");
      assert(normalizeRouteMode(mode.label) === id && normalizeRouteMode(mode.labelUk) === id, id + " accepts both labels");
      const roadSegments = [{ points: [P(0, 0), P(800, 0)], surface: "dirt_road", widthM: 5 }];
      const route = planFastestRoute({
        start: P(0, 0), goal: P(800, 0), waypoints: [P(400, 0)], profileId: "btr80",
        roadSegments, routeMode: id,
      });
      assert(route.found, id + " route found");
      assert(route.routeModeLabel === mode.label, id + " result uses Russian label");
      visit(route, id);
      const trivial = planFastestRoute({ start: P(0, 0), goal: P(0, 0), profileId: "btr80", routeMode: id });
      visit(trivial, id + " trivial");

      texts.length = 0;
      layer.setActiveRoute(route);
      layer.render();
      const badge = texts.join(" | ");
      assert(badge.includes(mode.label), id + " map badge shows Russian label; got: " + badge);
      if (mode.labelUk !== mode.label) assert(!ukrainian.test(badge), id + " map badge has no Ukrainian; got: " + badge);

      texts.length = 0;
      layer.setActiveRoute({ ...route, routeModeLabel: mode.labelUk });
      layer.render();
      assert(texts.join(" | ").includes(mode.label), id + " map badge resolves mode id to Russian");
    }
    assert(checked > 0, "Russian fields checked");
    layer.destroy();
  });

  test("12. No route style colour is orange (same criterion as the map-layer test)", () => {
    const ORANGE_RE = /#(?:f97316|fb923c|f59e0b|ea580c|fdba74|fb923c|f97316|ff8c00|ffa500|ff7f00|f60|f90)\b|orange|rgba?\(\s*(?:249\s*,\s*115|251\s*,\s*146|245\s*,\s*158|234\s*,\s*88)/i;
    const entries = Object.entries(ROUTE_SURFACE_STYLES);
    for (const [key, style] of entries) {
      assert(!ORANGE_RE.test(String(style.color)), key + " must not be orange: " + style.color);
      assert(style.color.toLowerCase() !== "#431407", key + " must not use dark orange");
      for (const kind of ["road", "cross_country"]) {
        const seg = styleForSegment(kind, key);
        assert(!ORANGE_RE.test(String(seg.color)), kind + " " + key + " must not be orange: " + seg.color);
      }
    }
    for (const kind of ["road", "cross_country"]) {
      const seg = styleForSegment(kind, undefined);
      assert(!ORANGE_RE.test(String(seg.color)), kind + " fallback must not be orange: " + seg.color);
    }
    assert(new Set(entries.map(([, style]) => style.color.toLowerCase())).size === entries.length, "surface colours are distinct");
  });

const summary = summarize();
for (const r of summary.results) {
  console.log((r.ok ? "PASS" : "FAIL") + " " + r.name + (r.ok ? "" : "\n  " + r.error));
}
console.log("TOTAL: " + summary.passed + "/" + summary.total);
if (summary.failed > 0) process.exit(1);
