// Тесты визуализации зон КБР/РТР и уровней детализации знаков по слиянию сенсоров.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as V from "../src/sensor_viz.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("PASS " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n" + (e && e.stack ? e.stack : String(e)));
  }
}

const PALE_STROKE = "rgba(220, 72, 72, 0.55)";
const PALE_FILL = "rgba(220, 72, 72, 0.12)";

const cbrBase = {
  id: "cb-1",
  type: "cbr",
  launch: { center: { x: 120, y: 320 }, radiusM: 200, semiMinorM: 140, rotationDeg: 20 },
  impact: { center: { x: 520, y: 140 }, radiusM: 110 },
};
const cbrUnconfirmed = { ...cbrBase, impactConfirmed: false };
const cbrConfirmed = { ...cbrBase, impactConfirmed: true };
const sigintEvent = {
  id: "sg-1",
  type: "sigint",
  estimatedPosition: { x: 300, y: 220 },
  errorRadiusM: 160,
  stations: [
    { id: "st-1", position: { x: 40, y: 60 } },
    { id: "st-2", position: { x: 620, y: 90 }, bearingDeg: 245 },
  ],
};

function alphaOf(rgba) {
  const m = /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/.exec(rgba);
  assert.ok(m, "rgba alpha in " + rgba);
  return Number(m[1]);
}

function xmlWellFormed(svg) {
  assert.ok(svg.startsWith("<svg "), "starts with <svg");
  assert.ok(svg.endsWith("</svg>"), "ends with </svg>");
  const stack = [];
  const re = /<(\/?)([A-Za-z][\w-]*)((?:\s+[\w:-]+="[^"<>]*")*)\s*(\/?)>/g;
  let last = 0;
  let m;
  while ((m = re.exec(svg))) {
    const between = svg.slice(last, m.index);
    assert.ok(!between.includes("<") && !between.includes(">"), "stray angle bracket in text");
    assert.ok(!/&(?!amp;|lt;|gt;|quot;|apos;)/.test(between), "unescaped ampersand in text");
    last = m.index + m[0].length;
    if (m[1] === "/") assert.equal(stack.pop(), m[2], "closing tag mismatch");
    else if (m[4] !== "/") stack.push(m[2]);
  }
  const tail = svg.slice(last);
  assert.ok(!tail.includes("<") && !tail.includes(">"), "stray bracket at tail");
  assert.equal(stack.length, 0, "unclosed tags");
}

function mockCtx(withEllipse = true) {
  const calls = [];
  const ctx = {
    calls,
    save() { calls.push(["save"]); },
    restore() { calls.push(["restore"]); },
    beginPath() { calls.push(["beginPath"]); },
    closePath() { calls.push(["closePath"]); },
    moveTo(x, y) { calls.push(["moveTo", x, y]); },
    lineTo(x, y) { calls.push(["lineTo", x, y]); },
    quadraticCurveTo(a, b, c, d) { calls.push(["quadraticCurveTo", a, b, c, d]); },
    stroke() { calls.push(["stroke"]); },
    fill() { calls.push(["fill"]); },
    setLineDash(d) { calls.push(["setLineDash", d.slice()]); },
    fillText(t, x, y) { calls.push(["fillText", t, x, y]); },
  };
  if (withEllipse) ctx.ellipse = (x, y, rx, ry, rot, a0, a1) => { calls.push(["ellipse", x, y, rx, ry, rot]); };
  return ctx;
}

function balanced(calls) {
  let depth = 0;
  for (const c of calls) {
    if (c[0] === "save") depth++;
    if (c[0] === "restore") depth--;
    assert.ok(depth >= 0, "restore without save");
  }
  assert.equal(depth, 0, "save/restore balanced");
}

// ---------- Контракт ----------
test("contract version", () => {
  assert.equal(V.SENSOR_VIZ_CONTRACT_VERSION, "1.0.0");
  for (const f of ["buildSensorZoneOverlaySpec", "renderSensorZoneSvg", "drawSensorZonesOnCanvas", "renderFusedContactSymbolSvg", "resolveFusionClassificationLevel"]) {
    assert.equal(typeof V[f], "function", f);
  }
});

// ---------- buildSensorZoneOverlaySpec: КБР ----------
test("CBR unconfirmed: pale-red dashed launch zone, trajectory with uncertainty, dashed approximate impact zone", () => {
  const spec = V.buildSensorZoneOverlaySpec(cbrUnconfirmed);
  assert.equal(spec.contractVersion, "1.0.0");
  assert.deepEqual(Object.keys(spec).filter((k) => k !== "bounds").sort(), ["bearingRays", "contractVersion", "impactMarkers", "trajectories", "zones"]);
  const launch = spec.zones.find((z) => z.role === "launch");
  assert.ok(launch, "launch zone");
  assert.equal(launch.sensorType, "cbr");
  assert.equal(launch.stroke, PALE_STROKE);
  assert.equal(launch.fill, PALE_FILL);
  assert.deepEqual(launch.dash, [8, 6]);
  assert.equal(launch.rx, 200);
  assert.equal(launch.ry, 140);
  assert.equal(launch.rotationDeg, 20);
  assert.deepEqual(launch.center, { x: 120, y: 320 });
  const impactZone = spec.zones.find((z) => z.role === "impact_approx");
  assert.ok(impactZone, "approximate impact zone");
  assert.equal(impactZone.stroke, PALE_STROKE);
  assert.equal(impactZone.fill, PALE_FILL);
  assert.deepEqual(impactZone.dash, [8, 6]);
  assert.equal(impactZone.rx, 110);
  assert.equal(spec.trajectories.length, 1);
  const tr = spec.trajectories[0];
  assert.equal(tr.role, "trajectory");
  assert.ok(tr.corridor.length >= 6, "error corridor polygon");
  assert.ok(tr.errorHalfWidthStart > 0 && tr.errorHalfWidthEnd > 0, "uncertainty widths");
  assert.deepEqual(tr.dash, [8, 6]);
  assert.equal(spec.impactMarkers.length, 0, "no precise marker before confirmation");
});

test("CBR confirmed: precise impact marker, narrowed launch ellipse, higher contrast", () => {
  const un = V.buildSensorZoneOverlaySpec(cbrUnconfirmed);
  const co = V.buildSensorZoneOverlaySpec(cbrConfirmed);
  const lu = un.zones.find((z) => z.role === "launch");
  const lc = co.zones.find((z) => z.role === "launch");
  assert.ok(lc.rx < lu.rx && lc.ry < lu.ry, "launch ellipse narrowed");
  assert.ok(lc.rx / lu.rx >= 0.5 && lc.rx / lu.rx <= 0.7, "narrow factor within 0.55..0.65 range");
  assert.ok(alphaOf(lc.stroke) > alphaOf(lu.stroke), "higher contrast stroke");
  assert.ok(alphaOf(lc.fill) > alphaOf(lu.fill), "higher contrast fill");
  assert.equal(lc.confirmed, true);
  assert.equal(lc.narrowed, true);
  assert.equal(co.zones.filter((z) => z.role === "impact_approx").length, 0, "approximate impact zone replaced");
  assert.equal(co.impactMarkers.length, 1);
  const mk = co.impactMarkers[0];
  assert.equal(mk.precise, true);
  assert.equal(mk.x, 520);
  assert.equal(mk.y, 140);
  assert.ok(alphaOf(mk.stroke) > alphaOf(lu.stroke), "marker higher contrast");
  const tu = un.trajectories[0];
  const tc = co.trajectories[0];
  assert.equal(tc.role, "backtrack");
  assert.ok(tc.errorHalfWidthStart < tu.errorHalfWidthStart, "back-tracked corridor narrowed");
  assert.ok(alphaOf(tc.stroke) > alphaOf(tu.stroke), "back-tracked trajectory higher contrast");
});

test("CBR confirmed: already narrowed input is not narrowed twice", () => {
  const co = V.buildSensorZoneOverlaySpec(cbrConfirmed);
  const pre = V.buildSensorZoneOverlaySpec({ ...cbrConfirmed, narrowed: true });
  assert.equal(pre.zones.find((z) => z.role === "launch").rx, 200);
  assert.equal(co.zones.find((z) => z.role === "launch").rx, 120);
});

test("CBR aliases kbr / counter_battery and Russian type, arrays and wrappers", () => {
  for (const type of ["kbr", "counter_battery", "КБР"]) {
    const s = V.buildSensorZoneOverlaySpec({ ...cbrUnconfirmed, type });
    assert.equal(s.zones.length, 2, type);
    assert.equal(s.zones[0].sensorType, "cbr");
  }
  const arr = V.buildSensorZoneOverlaySpec([cbrUnconfirmed, sigintEvent]);
  assert.equal(arr.zones.filter((z) => z.sensorType === "cbr").length, 2);
  assert.equal(arr.zones.filter((z) => z.sensorType === "sigint").length, 1);
  const wrapped = V.buildSensorZoneOverlaySpec({ events: [cbrConfirmed] });
  assert.equal(wrapped.impactMarkers.length, 1);
});

test("CBR polygon launch area is supported and narrowed when confirmed", () => {
  const poly = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 60 }, { x: 0, y: 60 }];
  const a = V.buildSensorZoneOverlaySpec({ type: "cbr", launch: { polygon: poly }, impact: { x: 400, y: 300 } });
  const b = V.buildSensorZoneOverlaySpec({ type: "cbr", impactConfirmed: true, launch: { polygon: poly }, impact: { x: 400, y: 300 } });
  const za = a.zones.find((z) => z.role === "launch");
  const zb = b.zones.find((z) => z.role === "launch");
  assert.equal(za.shape, "polygon");
  assert.equal(za.points.length, 4);
  const width = (z) => Math.max(...z.points.map((p) => p.x)) - Math.min(...z.points.map((p) => p.x));
  assert.ok(width(zb) < width(za), "polygon narrowed");
  assert.equal(b.impactMarkers[0].precise, true);
});

test("coordinates: easting/northing, MGRS, project() and pxPerMeter", () => {
  const en = V.buildSensorZoneOverlaySpec({ type: "cbr", launch: { easting: 300000, northing: 5600000, radiusM: 200 }, impact: { easting: 303000, northing: 5601000, radiusM: 80 } });
  const lz = en.zones.find((z) => z.role === "launch");
  assert.deepEqual(lz.center, { x: 300000, y: -5600000 });
  assert.equal(lz.rx, 200);
  const mg = V.buildSensorZoneOverlaySpec({ type: "cbr", launch: { mgrs: "36UUB0100090000", radiusM: 300 }, impact: { mgrs: "36UUB0500092000", radiusM: 100 } });
  assert.equal(mg.zones.length, 2);
  assert.equal(mg.zones[0].rx, 300);
  const pr = V.buildSensorZoneOverlaySpec(
    { type: "cbr", launch: { easting: 300000, northing: 5600000, radiusM: 300 }, impact: { easting: 304000, northing: 5602000, radiusM: 100 } },
    { project: (p) => ({ x: (p.easting - 300000) / 2, y: (5602000 - p.northing) / 2 }) },
  );
  assert.deepEqual(pr.zones[0].center, { x: 0, y: 1000 });
  assert.equal(pr.zones[0].rx, 150, "radius scaled by projection");
  const sc = V.buildSensorZoneOverlaySpec(cbrUnconfirmed, { pxPerMeter: 0.5 });
  assert.equal(sc.zones[0].rx, 100);
  const nest = V.buildSensorZoneOverlaySpec({ type: "sigint", position: { position: { x: 10, y: 20 } }, errorRadiusM: 30 });
  assert.deepEqual(nest.zones[0].center, { x: 10, y: 20 });
});

// ---------- buildSensorZoneOverlaySpec: РТР ----------
test("SIGINT: pale-red dashed [6,6] emitter ellipse and faint bearing rays from stations", () => {
  for (const type of ["sigint", "rtr", "triangulation", "РТР"]) {
    const spec = V.buildSensorZoneOverlaySpec({ ...sigintEvent, type });
    assert.equal(spec.zones.length, 1, type);
    const z = spec.zones[0];
    assert.equal(z.sensorType, "sigint");
    assert.equal(z.role, "emitter");
    assert.equal(z.stroke, PALE_STROKE);
    assert.equal(z.fill, PALE_FILL);
    assert.deepEqual(z.dash, [6, 6]);
    assert.equal(z.rx, 160);
    assert.equal(spec.bearingRays.length, 2);
    for (const r of spec.bearingRays) {
      assert.ok(alphaOf(r.stroke) < alphaOf(PALE_STROKE), "ray is faint");
      assert.ok(r.dash.length === 2);
    }
    assert.deepEqual(spec.bearingRays[0].from, { x: 40, y: 60 });
    // Луч без пеленга идёт от станции через район излучателя.
    const r0 = spec.bearingRays[0];
    const cross = (r0.to.x - r0.from.x) * (220 - r0.from.y) - (r0.to.y - r0.from.y) * (300 - r0.from.x);
    assert.ok(Math.abs(cross) < 1e-6, "ray passes through emitter center");
    // Луч с пеленгом 245° направлен на запад-юго-запад.
    const r1 = spec.bearingRays[1];
    assert.ok(r1.to.x < r1.from.x && r1.to.y > r1.from.y, "bearing 245 direction");
  }
});

test("SIGINT without stations has no rays; polygon emitter supported; istar finding shape", () => {
  const s = V.buildSensorZoneOverlaySpec({ type: "rtr", estimatedPosition: { x: 5, y: 5 }, errorRadiusM: 50 });
  assert.equal(s.bearingRays.length, 0);
  const p = V.buildSensorZoneOverlaySpec({ kind: "sigint", emitterArea: { polygon: [[0, 0], [40, 0], [20, 30]] } });
  assert.equal(p.zones[0].shape, "polygon");
  assert.deepEqual(p.zones[0].dash, [6, 6]);
  const f = V.buildSensorZoneOverlaySpec({ source: "sigint", estimatedPosition: { mgrs: "36UUB0200091000" }, errorRadiusM: 220, stationId: "sigint-1" });
  assert.equal(f.zones[0].sensorType, "sigint");
  assert.equal(f.zones[0].rx, 220);
});

test("built spec passed back is preserved", () => {
  const s = V.buildSensorZoneOverlaySpec(cbrConfirmed);
  const again = V.buildSensorZoneOverlaySpec(s);
  assert.deepEqual(again, s);
  assert.notEqual(again, s);
});

// ---------- renderSensorZoneSvg ----------
test("renderSensorZoneSvg: deterministic standalone SVG with dash arrays", () => {
  const a = V.renderSensorZoneSvg(cbrUnconfirmed);
  const b = V.renderSensorZoneSvg(V.buildSensorZoneOverlaySpec(cbrUnconfirmed));
  assert.equal(a, b, "raw input and built spec render identically");
  assert.equal(a, V.renderSensorZoneSvg(cbrUnconfirmed));
  assert.ok(a.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  xmlWellFormed(a);
  assert.ok(a.includes('stroke-dasharray="8,6"'));
  assert.ok(a.includes('stroke="' + PALE_STROKE + '"'));
  assert.ok(a.includes('fill="' + PALE_FILL + '"'));
  assert.ok(a.includes('class="sensor-trajectory-corridor"'));
  assert.ok(!a.includes('data-precise="true"'));
  const sg = V.renderSensorZoneSvg(sigintEvent);
  xmlWellFormed(sg);
  assert.ok(sg.includes('stroke-dasharray="6,6"'));
  assert.equal((sg.match(/class="sensor-bearing-ray"/g) || []).length, 2);
});

test("renderSensorZoneSvg: precise impact marker only when impactConfirmed", () => {
  const co = V.renderSensorZoneSvg(cbrConfirmed);
  xmlWellFormed(co);
  assert.ok(co.includes('class="sensor-impact-marker precise"'));
  assert.ok(co.includes('data-precise="true"'));
  assert.ok(co.includes('class="impact-crosshair"'));
  assert.ok(co.includes('data-confirmed="true"'));
  assert.ok(!co.includes("impact_approx"));
  const un = V.renderSensorZoneSvg(cbrUnconfirmed);
  assert.ok(!un.includes("sensor-impact-marker precise"));
});

test("renderSensorZoneSvg: XML escaping of labels", () => {
  const evil = '<script>&"\'>';
  const svg = V.renderSensorZoneSvg({ ...cbrUnconfirmed, label: evil });
  xmlWellFormed(svg);
  assert.ok(!svg.includes("<script>"));
  assert.ok(svg.includes("&lt;script&gt;&amp;&quot;&apos;&gt;"));
  const svg2 = V.renderSensorZoneSvg({ ...cbrConfirmed, impactLabel: evil });
  xmlWellFormed(svg2);
  assert.ok(!svg2.includes("<script>"));
  const svg3 = V.renderSensorZoneSvg({ ...sigintEvent, label: evil });
  xmlWellFormed(svg3);
  assert.ok(!svg3.includes("<script>"));
  const svg4 = V.renderSensorZoneSvg(sigintEvent, { title: evil });
  xmlWellFormed(svg4);
  assert.ok(!svg4.includes("<script>"));
});

// ---------- drawSensorZonesOnCanvas ----------
test("drawSensorZonesOnCanvas: CBR unconfirmed, CBR confirmed, SIGINT draw without DOM globals", () => {
  assert.equal(typeof globalThis["win" + "dow"], "undefined");
  assert.equal(typeof globalThis["docu" + "ment"], "undefined");
  for (const input of [cbrUnconfirmed, cbrConfirmed, sigintEvent]) {
    const ctx = mockCtx();
    const spec = V.drawSensorZonesOnCanvas(ctx, input);
    assert.equal(spec.contractVersion, "1.0.0");
    const names = ctx.calls.map((c) => c[0]);
    assert.ok(names.includes("setLineDash"));
    assert.ok(names.includes("stroke"));
    assert.ok(names.includes("fill"));
    assert.ok(names.includes("ellipse"));
    assert.equal(names[0], "save");
    assert.equal(names[names.length - 1], "restore");
    balanced(ctx.calls);
  }
  const un = mockCtx();
  V.drawSensorZonesOnCanvas(un, cbrUnconfirmed);
  assert.ok(un.calls.some((c) => c[0] === "setLineDash" && c[1].join(",") === "8,6"));
  assert.ok(un.calls.some((c) => c[0] === "quadraticCurveTo"));
  const co = mockCtx();
  V.drawSensorZonesOnCanvas(co, cbrConfirmed);
  const cross = co.calls.filter((c) => c[0] === "lineTo").length;
  assert.ok(cross >= 4, "crosshair lines of precise marker");
  const sg = mockCtx();
  V.drawSensorZonesOnCanvas(sg, sigintEvent);
  assert.ok(sg.calls.some((c) => c[0] === "setLineDash" && c[1].join(",") === "6,6"));
  assert.ok(sg.calls.some((c) => c[0] === "setLineDash" && c[1].join(",") === "3,5"), "bearing rays dashed");
  // Контекст без ellipse(): запасная отрисовка полигоном.
  const noEll = mockCtx(false);
  V.drawSensorZonesOnCanvas(noEll, sigintEvent);
  assert.ok(noEll.calls.some((c) => c[0] === "lineTo"));
  balanced(noEll.calls);
  // Спецификация напрямую.
  const direct = mockCtx();
  V.drawSensorZonesOnCanvas(direct, V.buildSensorZoneOverlaySpec(cbrConfirmed));
  assert.ok(direct.calls.length > 4);
});

// ---------- renderFusedContactSymbolSvg ----------
test("classification level resolution", () => {
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 1 }), "generic");
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 0 }), "generic");
  assert.equal(V.resolveFusionClassificationLevel({}), "generic");
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 2 }), "detailed");
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 3 }), "detailed");
  assert.equal(V.resolveFusionClassificationLevel({ confirmedSources: 2 }), "detailed");
  assert.equal(V.resolveFusionClassificationLevel({ confirmedSources: ["cbr", "sigint"] }), "detailed");
  assert.equal(V.resolveFusionClassificationLevel({ sources: ["uav"] }), "generic");
  assert.equal(V.resolveFusionClassificationLevel({ sources: [{ id: "a" }, { id: "b", confirmed: false }] }), "generic");
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 1, classificationLevel: "detailed" }), "detailed");
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 3, classificationLevel: "generic" }), "generic");
});

test("generic (1 source): frame + generic glyph, no echelon, no model leak", () => {
  const cases = [
    { category: "artillery", model: "Д-30", glyphCheck: (s) => /<circle [^>]*fill="#000000"/.test(s) },
    { category: "infantry", model: "АК-74", glyphCheck: (s) => (s.match(/<line /g) || []).length >= 2 },
    { category: "vehicle", model: "Т-72Б", glyphCheck: (s) => /<path /.test(s) },
    { category: "armor", model: "Т-72Б", glyphCheck: (s) => /<path /.test(s) },
  ];
  for (const c of cases) {
    const svg = V.renderFusedContactSymbolSvg({ sourceCount: 1, category: c.category, echelon: "platoon", model: c.model, side: "rf", label: c.model });
    xmlWellFormed(svg);
    assert.ok(svg.includes('data-classification-level="generic"'), c.category);
    assert.ok(svg.includes('data-affiliation="hostile"'));
    assert.ok(svg.includes("frame-hostile"), "hostile diamond frame");
    assert.ok(c.glyphCheck(svg), "generic glyph for " + c.category);
    assert.ok(!svg.includes("echelon"), "no echelon amplifier for " + c.category);
    assert.ok(!svg.includes(c.model), "model hidden for " + c.category);
    assert.ok(!svg.includes("fused-model-label"));
    assert.ok(!svg.includes("fused-sensor-badge"));
    assert.ok(!/data-echelon=/.test(svg));
  }
  // SIDC амплификатор эшелона = 00 даже если эшелон передан.
  const svg = V.renderFusedContactSymbolSvg({ sources: ["cbr"], unitType: "artillery", echelon: "battery", equipment: "Д-30" });
  assert.ok(!svg.includes("Д-30"));
});

test("detailed (2-3 sources): echelon amplifier, escaped model label, sensor count badge", () => {
  const sq = V.renderFusedContactSymbolSvg({ sourceCount: 2, category: "infantry", echelon: "squad", model: "БМП-2", side: "rf" });
  assert.ok(sq.includes('data-classification-level="detailed"'));
  assert.ok(sq.includes("echelon-squad"), "squad dots");
  const pl = V.renderFusedContactSymbolSvg({ confirmedSources: 3, category: "infantry", echelon: "platoon", model: "БМП-2", side: "rf" });
  assert.ok(pl.includes("echelon-platoon"), "platoon dots");
  assert.equal((pl.match(/<circle [^>]*r="2.4" fill="#000000"/g) || []).length, 3, "three platoon dots");
  const bt = V.renderFusedContactSymbolSvg({ sources: ["cbr", "sigint", "uav"], category: "artillery", echelon: "battery", model: "Д-30", side: "rf" });
  xmlWellFormed(bt);
  assert.ok(bt.includes("echelon-company"), "battery bar");
  assert.ok(bt.includes('class="fused-model-label"'));
  assert.ok(bt.includes(">Д-30</text>"));
  assert.ok(bt.includes('class="fused-sensor-badge" data-confirmed-sources="3"'));
  assert.ok(/>3<\/text>/.test(bt));
  assert.ok(bt.includes("frame-hostile"));
  const tank = V.renderFusedContactSymbolSvg({ sourceCount: 2, category: "armor", echelon: "platoon", model: "Т-72Б" });
  assert.ok(tank.includes(">Т-72Б</text>"));
  assert.ok(tank.includes('data-confirmed-sources="2"'));
  assert.ok(tank.includes(">2</text>"));
  const bmp = V.renderFusedContactSymbolSvg({ sourceCount: 2, model: "БМП-2", echelon: "squad" });
  assert.ok(bmp.includes('data-category="mechanized"'), "category inferred from model");
  assert.ok(bmp.includes(">БМП-2</text>"));
  const friendly = V.renderFusedContactSymbolSvg({ sourceCount: 2, category: "infantry", echelon: "squad", side: "zsu" });
  assert.ok(friendly.includes("frame-friendly"));
});

test("fused symbols: determinism and XML escaping of model labels", () => {
  const c = { sourceCount: 2, category: "artillery", echelon: "battery", model: '<script>&"\'>Д-30' };
  const a = V.renderFusedContactSymbolSvg(c);
  const b = V.renderFusedContactSymbolSvg({ ...c });
  assert.equal(a, b);
  xmlWellFormed(a);
  assert.ok(!a.includes("<script>"));
  assert.ok(a.includes("&lt;script&gt;&amp;&quot;&apos;&gt;Д-30"));
  const g = { sourceCount: 1, category: "infantry", model: "<b>" };
  assert.equal(V.renderFusedContactSymbolSvg(g), V.renderFusedContactSymbolSvg(g));
  assert.ok(!V.renderFusedContactSymbolSvg(g).includes("<b>"));
  assert.equal(V.renderSensorZoneSvg([cbrConfirmed, sigintEvent]), V.renderSensorZoneSvg([cbrConfirmed, sigintEvent]));
  assert.deepEqual(V.buildSensorZoneOverlaySpec([cbrConfirmed, sigintEvent]), V.buildSensorZoneOverlaySpec([cbrConfirmed, sigintEvent]));
});

// ---------- Уточнение: оптический контакт БпЛА, потерянный контакт, раскрытая ОШС ----------
test("UAV optical contact (orbatKnown: false): vehicle/unit class shown, no echelon/unit number/callsign/model", () => {
  for (const [vt, caption] of [["btr", "БТР"], ["bmp", "БМП"], ["tank", "танк"], ["gun", "пушка"], ["infantry", "пехота"]]) {
    const svg = V.renderFusedContactSymbolSvg({
      id: "uav-" + vt, sourceCount: 1, source: "uav_optical", orbatKnown: false, vehicleType: vt,
      echelon: "platoon", unitNumber: 3, unitName: "2 мсв", callsign: "Сокол-7", model: "Т-72Б", side: "rf",
    });
    xmlWellFormed(svg);
    assert.ok(svg.includes('data-classification-level="generic"'), vt);
    assert.ok(svg.includes('data-orbat-known="false"'), vt);
    assert.ok(svg.includes("frame-hostile"), "APP-6D frame " + vt);
    assert.ok(svg.includes('class="fused-class-label"') && svg.includes(">" + caption + "</text>"), "class caption " + caption);
    assert.ok(!svg.includes("echelon"), "no echelon amplifier " + vt);
    assert.ok(!svg.includes("Сокол-7"), "no callsign " + vt);
    assert.ok(!svg.includes("2 мсв"), "no unit name " + vt);
    assert.ok(!svg.includes("№ 3"), "no unit number " + vt);
    assert.ok(!svg.includes("Т-72Б"), "no specific model " + vt);
    assert.ok(!svg.includes("fused-orbat-label") && !svg.includes("fused-sensor-badge"));
  }
  // orbatKnown: false перекрывает число источников.
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 3, orbatKnown: false }), "generic");
});

test("SIGINT confirmed (orbatKnown: true / 2-3 sources): echelon + unit/callsign + model + sensor badge", () => {
  const svg = V.renderFusedContactSymbolSvg({
    id: "sig-7", sourceCount: 3, orbatKnown: true, category: "armor", echelon: "platoon",
    unitName: "2 мсв", unitNumber: 3, callsign: "Сокол-7", model: "Т-72Б", side: "rf",
  });
  xmlWellFormed(svg);
  assert.ok(svg.includes('data-classification-level="detailed"'));
  assert.ok(svg.includes('data-orbat-known="true"'));
  assert.ok(svg.includes("echelon-platoon"), "echelon amplifier");
  assert.ok(svg.includes('class="fused-orbat-label"'));
  assert.ok(svg.includes("2 мсв") && svg.includes("№ 3") && svg.includes("«Сокол-7»"), "unit + number + callsign");
  assert.ok(svg.includes(">Т-72Б</text>"), "specific model");
  assert.ok(svg.includes('data-confirmed-sources="3"'));
  const two = V.renderFusedContactSymbolSvg({ sources: ["sigint", "cbr"], category: "artillery", echelon: "battery", callsign: "Грач", model: "Д-30" });
  assert.ok(two.includes("echelon-company") && two.includes("«Грач»") && two.includes(">Д-30</text>"));
  assert.ok(two.includes('data-confirmed-sources="2"'));
  assert.equal(V.resolveFusionClassificationLevel({ sourceCount: 1, orbatKnown: true }), "detailed");
  const evil = V.renderFusedContactSymbolSvg({ orbatKnown: true, sourceCount: 2, category: "mechanized", echelon: "squad", callsign: '<i>&"\'>', model: "БМП-2" });
  xmlWellFormed(evil);
  assert.ok(!evil.includes("<i>"));
  assert.ok(evil.includes("&lt;i&gt;&amp;&quot;&apos;&gt;"));
});

test("ghost contact: semi-transparent 0.35-0.45, dashed muted outline, optional staleness label", () => {
  const g = V.renderFusedContactSymbolSvg({ id: "g1", status: "ghost", sourceCount: 1, vehicleType: "tank", side: "rf" });
  xmlWellFormed(g);
  const op = /class="fused-ghost" opacity="([0-9.]+)"/.exec(g);
  assert.ok(op, "ghost group with opacity");
  const o = Number(op[1]);
  assert.ok(o >= 0.35 && o <= 0.45, "opacity within 0.35..0.45, got " + o);
  assert.ok(g.includes('data-status="ghost"'));
  assert.ok(/class="frame frame-hostile"[^>]*stroke-dasharray="4,3"/.test(g), "dashed outline");
  assert.ok(/class="frame frame-hostile"[^>]*stroke-opacity="0.7"/.test(g), "muted outline");
  assert.ok(g.includes(">танк</text>"));
  assert.ok(!g.includes("fused-staleness-label"), "no age label when not supplied");
  const aged = V.renderFusedContactSymbolSvg({ status: "ghost", vehicleType: "bmp", ageSec: 300 });
  assert.ok(aged.includes('class="fused-staleness-label"') && aged.includes("−5 мин"));
  const lbl = V.renderFusedContactSymbolSvg({ status: "ghost", vehicleType: "bmp", lastSeenLabel: '<b>7 мин назад</b>' });
  xmlWellFormed(lbl);
  assert.ok(lbl.includes("&lt;b&gt;7 мин назад&lt;/b&gt;"));
  const clampedHi = V.renderFusedContactSymbolSvg({ status: "ghost", vehicleType: "btr", opacity: 0.9 });
  assert.ok(Number(/opacity="([0-9.]+)"/.exec(clampedHi)[1]) <= 0.45);
  const clampedLo = V.renderFusedContactSymbolSvg({ status: "ghost", vehicleType: "btr" }, { ghostOpacity: 0.1 });
  assert.ok(Number(/opacity="([0-9.]+)"/.exec(clampedLo)[1]) >= 0.35);
  // Потерянный уточнённый контакт сохраняет ОШС, но полупрозрачен.
  const gd = V.renderFusedContactSymbolSvg({ status: "ghost", orbatKnown: true, sourceCount: 2, category: "artillery", echelon: "battery", model: "Д-30", ageSec: 45 });
  xmlWellFormed(gd);
  assert.ok(gd.includes("echelon-company") && gd.includes(">Д-30</text>") && gd.includes('opacity="0.4"') && gd.includes("−45 с"));
  const active = V.renderFusedContactSymbolSvg({ status: "active", vehicleType: "tank" });
  assert.ok(!active.includes("fused-ghost") && !active.includes('stroke-dasharray="4,3"'));
});

test("ghost and active contacts of the same vehicle type coexist without auto-merging", () => {
  const contacts = [
    { id: "ghost-tank", status: "ghost", vehicleType: "tank", lastKnownPosition: { x: 100, y: 100 }, lastSeenLabel: "5 мин назад" },
    { id: "active-tank", status: "active", vehicleType: "tank", position: { x: 190, y: 130 } },
  ];
  const svg = V.renderFusedContactsSvg(contacts);
  xmlWellFormed(svg);
  assert.ok(svg.includes('data-contact-count="2"'), "both contacts kept");
  assert.equal((svg.match(/class="fused-contact-placement /g) || []).length, 2);
  assert.ok(svg.includes('data-contact-id="ghost-tank"') && svg.includes('data-contact-id="active-tank"'));
  assert.ok(/data-contact-id="ghost-tank"[^>]*data-status="ghost"[^>]*data-x="100" data-y="100"/.test(svg), "ghost at last known position");
  assert.ok(/data-contact-id="active-tank"[^>]*data-status="active"[^>]*data-x="190" data-y="130"/.test(svg), "active at current position");
  assert.equal((svg.match(/class="fused-ghost" opacity="0.4"/g) || []).length, 1, "only the ghost is faded");
  assert.equal((svg.match(/>танк<\/text>/g) || []).length, 2, "same type rendered twice, independently");
  assert.equal(svg, V.renderFusedContactsSvg(contacts), "deterministic");
  // Совпадающие позиции тоже не сливаются.
  const same = V.renderFusedContactsSvg([
    { id: "g", status: "ghost", vehicleType: "btr", lastKnownPosition: { x: 50, y: 50 } },
    { id: "a", vehicleType: "btr", position: { x: 50, y: 50 } },
  ]);
  assert.ok(same.includes('data-contact-count="2"'));
  assert.equal((same.match(/class="fused-contact-placement /g) || []).length, 2);
  // Входные объекты не мутируются.
  assert.equal(contacts[0].status, "ghost");
});

// ---------- Гигиена ----------
test("hygiene: no Math.random, no banned abbreviation, no DOM globals, no external sources", () => {
  const files = ["../src/sensor_viz.js", "./sensor_viz.test.mjs"];
  const banned = new RegExp("\\u0411\\u0420\\u041e");
  for (const f of files) {
    const txt = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.equal((txt.match(/Math\.random\(/g) || []).length, 0, f + " Math.random");
    assert.ok(!banned.test(txt), f + " banned abbreviation");
    assert.ok(!new RegExp("\b" + "win" + "dow" + "\b").test(txt), f + " DOM global");
    assert.ok(!new RegExp("\b" + "docu" + "ment" + "\b").test(txt), f + " DOM global");
    assert.ok(!/https?:\/\//.test(txt.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")), f + " external url");
  }
});

console.log("\n" + passed + "/" + (passed + failed) + " PASS");
if (failed) process.exit(1);
