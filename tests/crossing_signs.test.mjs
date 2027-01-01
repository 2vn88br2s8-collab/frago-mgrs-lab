// tests/crossing_signs.test.mjs — знаки переправ (crossing_viz)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as CV from "../src/crossing_viz.js";
import { getKnownCrossingsForSide } from "../src/engineering_crossings.js";

const DATA = JSON.parse(fs.readFileSync(new URL("../data/crossing_signs.json", import.meta.url), "utf8"));

function createMockCanvas() {
  const ops = [];
  const rec = (op) => (...args) => ops.push({ op, args });
  const ctx = {
    ops,
    save: rec("save"), restore: rec("restore"), beginPath: rec("beginPath"), closePath: rec("closePath"),
    moveTo: rec("moveTo"), lineTo: rec("lineTo"), arc: rec("arc"), stroke: rec("stroke"), fill: rec("fill"),
    fillText: rec("fillText"), strokeText: rec("strokeText"), setLineDash: rec("setLineDash"),
    set strokeStyle(v) { ops.push({ op: "strokeStyle", args: [v] }); },
    set fillStyle(v) { ops.push({ op: "fillStyle", args: [v] }); },
    set lineWidth(v) { ops.push({ op: "lineWidth", args: [v] }); },
    set globalAlpha(v) { ops.push({ op: "globalAlpha", args: [v] }); },
    set font(v) { ops.push({ op: "font", args: [v] }); },
    set textAlign(v) {}, set textBaseline(v) {}, set lineJoin(v) {}, set lineCap(v) {},
  };
  return { ctx, ops };
}

const ZONE = 33;
function line(e, n, len = 120, zone = ZONE) {
  return [
    { eastingM: e, northingM: n - len / 2, zone, hemisphere: "N" },
    { eastingM: e, northingM: n + len / 2, zone, hemisphere: "N" },
  ];
}
function crossing(id, type, extra = {}) {
  return {
    id, type, side: "zsu", status: "ready", polyline: line(500000, 5600000),
    progressMin: 40, totalBuildMin: 100, dismantleProgressMin: 25, recoveryTimeMin: 100,
    hp: 100, maxHp: 100, queue: [], detectedBy: { zsu: true },
    ...extra,
  };
}
const OPTS = { viewerSide: "zsu", pxPerMeter: 1, project: (p) => ({ x: p.eastingM - 499000, y: 5601000 - p.northingM }) };
const TYPES = ["ford_prep", "assault_boats", "ferry", "pontoon_bridge", "mechanized_bridge", "western_bridge_layer", "bridge_repair", "bridge", "ford"];

test("exports and contract", () => {
  assert.equal(CV.CROSSING_VIZ_CONTRACT_VERSION, "1.0.0");
  for (const f of ["buildCrossingOverlaySpec", "drawCrossingsOnCanvas", "renderCrossingsSvg", "renderCrossingSvg", "hitTestCrossings"]) {
    assert.equal(typeof CV[f], "function", f);
  }
});

test("every crossing type maps to a data sign and draws primitives", () => {
  const expect = {
    ford_prep: "ford", ford: "ford", assault_boats: "assault_crossing", ferry: "ferry",
    pontoon_bridge: "pontoon_bridge", mechanized_bridge: "folding_bridge", western_bridge_layer: "mobile_bridge",
    bridge_repair: "bridge_site", bridge: "bridge",
  };
  const state = { engineering: { crossings: TYPES.map((t, i) => crossing("c" + i, t, { polyline: line(500000 + i * 300, 5600000) })) } };
  const spec = CV.buildCrossingOverlaySpec(state, OPTS);
  assert.equal(spec.items.length, TYPES.length);
  for (const it of spec.items) {
    assert.equal(it.sign, expect[it.type], it.type);
    assert.ok(DATA.signs[it.sign], "sign in data");
    assert.equal(it.prims.filter((p) => p.role !== "progress").length >= DATA.signs[it.sign].primitives.length, true);
    assert.ok(it.prims.length > 0);
  }
  const svg = CV.renderCrossingsSvg(state, OPTS);
  for (const t of TYPES) assert.ok(svg.includes('data-crossing-type="' + t + '"'), t);
});

test("status treatments: building, operational, damaged, destroyed, dismantling, dismantled", () => {
  const mk = (status, extra = {}) => ({ engineering: { crossings: [crossing("s", "pontoon_bridge", { status, ...extra })] } });
  const one = (state) => CV.buildCrossingOverlaySpec(state, OPTS).items[0];

  const b = one(mk("building"));
  assert.equal(b.status, "building");
  assert.ok(b.prims.some((p) => Array.isArray(p.dash) && p.dash.length === 2), "building dashed");
  const ring = b.prims.find((p) => p.k === "progress");
  assert.ok(ring, "progress ring");
  assert.equal(ring.direction, "forward");
  assert.ok(Math.abs(ring.sweep - Math.PI * 2 * 0.4) < 0.01, "40% ring");
  assert.ok(b.labels.some((l) => l.kind === "progress" && l.text === "40%"));

  const op = one(mk("ready"));
  assert.equal(op.status, "operational");
  assert.ok(op.prims.every((p) => !p.dash), "operational solid");
  assert.ok(!op.prims.some((p) => p.k === "progress"));

  const dmg = one(mk("ready", { hp: 30 }));
  assert.equal(dmg.status, "damaged");
  assert.ok(dmg.prims.some((p) => p.role === "damage"));
  assert.ok(dmg.prims.every((p) => !p.dash));
  assert.equal(one(mk("damaged")).status, "damaged");

  const des = one(mk("destroyed"));
  assert.equal(des.status, "destroyed");
  assert.equal(des.prims.filter((p) => p.role === "destroyed").length, 2, "X");

  const dis = one(mk("dismantling"));
  assert.equal(dis.status, "dismantling");
  assert.ok(dis.prims.some((p) => Array.isArray(p.dash)));
  const rr = dis.prims.find((p) => p.k === "progress");
  assert.equal(rr.direction, "reverse");
  assert.ok(dis.prims.some((p) => p.role === "reverse"), "reverse indicator");
  assert.ok(dis.labels.some((l) => l.kind === "progress" && l.text === "25%"));

  assert.equal(CV.buildCrossingOverlaySpec(mk("dismantled"), OPTS).items.length, 0);
});

test("known-only: undetected enemy crossing is not drawn; own and detected are", () => {
  const state = {
    engineering: {
      crossings: [
        crossing("own", "ferry", { side: "zsu" }),
        crossing("enemy_hidden", "pontoon_bridge", { side: "rf", detectedBy: { rf: true }, polyline: line(500400, 5600000) }),
        crossing("enemy_seen", "ford_prep", { side: "rf", detectedBy: { rf: true, zsu: true }, polyline: line(500800, 5600000) }),
      ],
    },
  };
  const known = getKnownCrossingsForSide(state, "zsu").map((c) => c.id).sort();
  assert.deepEqual(known, ["enemy_seen", "own"]);
  const spec = CV.buildCrossingOverlaySpec(state, OPTS);
  assert.deepEqual(spec.items.map((i) => i.id).sort(), ["enemy_seen", "own"]);
  const svg = CV.renderCrossingsSvg(state, OPTS);
  assert.ok(!svg.includes("enemy_hidden"));
  const { ctx, ops } = createMockCanvas();
  CV.drawCrossingsOnCanvas(ctx, state, OPTS);
  assert.ok(ops.length > 0);
  // фактический список без обёртки состояния не читается
  assert.equal(CV.buildCrossingOverlaySpec(state.engineering.crossings, OPTS).items.length, 0);
  const rf = CV.buildCrossingOverlaySpec(state, { ...OPTS, viewerSide: "rf" });
  assert.deepEqual(rf.items.map((i) => i.id).sort(), ["enemy_hidden", "enemy_seen"]);
});

test("queue badge only when queue > 0", () => {
  const none = CV.buildCrossingOverlaySpec({ engineering: { crossings: [crossing("q0", "ferry", { queue: [] })] } }, OPTS).items[0];
  assert.equal(none.queueSize, 0);
  assert.ok(!none.labels.some((l) => l.kind === "queue"));
  const some = CV.buildCrossingOverlaySpec({ engineering: { crossings: [crossing("q3", "ferry", { queue: ["a", "b", "c"] })] } }, OPTS).items[0];
  assert.equal(some.queueSize, 3);
  assert.equal(some.labels.find((l) => l.kind === "queue").text, "3");
  assert.ok(CV.renderCrossingsSvg({ engineering: { crossings: [crossing("q3", "ferry", { queue: ["a", "b", "c"] })] } }, OPTS).includes('data-role="queue"'));
});

test("side colors and optional sideTones dark_blue", () => {
  const state = { engineering: { crossings: [crossing("z", "ferry"), crossing("r", "ferry", { side: "rf", detectedBy: { rf: true, zsu: true }, polyline: line(500500, 5600000) })] } };
  const plain = CV.buildCrossingOverlaySpec(state, OPTS);
  assert.equal(plain.items.find((i) => i.id === "z").color, DATA.style.colors.zsu.stroke);
  assert.equal(plain.items.find((i) => i.id === "r").color, DATA.style.colors.rf.stroke);
  const toned = CV.buildCrossingOverlaySpec(state, { ...OPTS, sideTones: { rf: "dark_blue" } });
  assert.equal(toned.items.find((i) => i.id === "z").color, DATA.style.colors.zsu.stroke);
  assert.equal(toned.items.find((i) => i.id === "r").color, DATA.style.tones.dark_blue.stroke);
  const svg = CV.renderCrossingsSvg(state, { ...OPTS, sideTones: { rf: "dark_blue" } });
  assert.ok(svg.includes(DATA.style.tones.dark_blue.stroke));
  assert.ok(!svg.includes(DATA.style.colors.rf.stroke));
});

test("zoom clamps and far-zoom labels hidden", () => {
  const state = { engineering: { crossings: [crossing("b", "ferry", { status: "building", queue: ["a"] })] } };
  const near = CV.buildCrossingOverlaySpec(state, { ...OPTS, pxPerMeter: 2 }).items[0];
  const far = CV.buildCrossingOverlaySpec(state, { ...OPTS, pxPerMeter: 0.05 }).items[0];
  assert.equal(near.detail, "near");
  assert.equal(far.detail, "far");
  assert.ok(near.frame.glyphPx <= DATA.style.maxGlyphRadiusPx && far.frame.glyphPx >= DATA.style.minGlyphRadiusPx);
  assert.ok(far.frame.glyphPx <= near.frame.glyphPx);
  assert.ok(near.labels.some((l) => l.kind === "progress"));
  assert.ok(!far.labels.some((l) => l.kind === "progress"), "percent hidden at far zoom");
  assert.ok(far.labels.some((l) => l.kind === "queue"), "queue badge stays compact");
  for (const it of [near, far]) for (const p of it.prims) assert.ok(p.width >= DATA.style.minStrokePx && p.width <= DATA.style.maxStrokePx * 1.4 + 1e-9);
  assert.ok(near.frame.halfSpanPx <= DATA.style.spanHalfPx.max);
});

test("linear signs follow the crossing axis", () => {
  const horiz = crossing("h", "ford_prep", { polyline: [{ eastingM: 500000, northingM: 5600000, zone: ZONE, hemisphere: "N" }, { eastingM: 500120, northingM: 5600000, zone: ZONE, hemisphere: "N" }] });
  const vert = crossing("v", "ford_prep");
  const h = CV.buildCrossingOverlaySpec({ engineering: { crossings: [horiz] } }, OPTS).items[0];
  const v = CV.buildCrossingOverlaySpec({ engineering: { crossings: [vert] } }, OPTS).items[0];
  assert.ok(Math.abs(h.axisDeg) < 1e-6, "east-west axis");
  assert.ok(Math.abs(Math.abs(v.axisDeg) - 90) < 1e-6, "north-south axis");
  const hp = h.prims[0].pts;
  const vp = v.prims[0].pts;
  const hx = Math.max(...hp.map((p) => p.x)) - Math.min(...hp.map((p) => p.x));
  const hy = Math.max(...hp.map((p) => p.y)) - Math.min(...hp.map((p) => p.y));
  const vx = Math.max(...vp.map((p) => p.x)) - Math.min(...vp.map((p) => p.x));
  const vy = Math.max(...vp.map((p) => p.y)) - Math.min(...vp.map((p) => p.y));
  assert.ok(hx > hy, "horizontal ford spans horizontally");
  assert.ok(vy > vx, "vertical ford spans vertically");
});

test("data-driven geometry: primitives come from JSON", () => {
  const src = fs.readFileSync(new URL("../src/crossing_viz.js", import.meta.url), "utf8");
  for (const sign of Object.keys(DATA.signs)) {
    assert.ok(Array.isArray(DATA.signs[sign].primitives) && DATA.signs[sign].primitives.length > 0, sign);
  }
  for (const t of TYPES) assert.ok(DATA.types[t], t);
  // нет отрисовки по типам в коде
  for (const t of ["ford_prep", "assault_boats", "pontoon_bridge", "mechanized_bridge", "western_bridge_layer", "bridge_repair"]) {
    assert.ok(!src.includes('"' + t + '"'), "type hardcoded: " + t);
  }
  const state = { engineering: { crossings: [crossing("p", "pontoon_bridge")] } };
  const it = CV.buildCrossingOverlaySpec(state, OPTS).items[0];
  const glyphPrims = it.prims.filter((p) => p.role === "glyph" || p.role === "frame");
  assert.equal(glyphPrims.length, DATA.signs.pontoon_bridge.primitives.length);
  const legend = CV.renderCrossingSvg("ferry", { side: "rf", size: 64 });
  assert.ok(legend.startsWith("<svg"));
  assert.ok(legend.includes('data-sign="ferry"'));
});

test("non-default UTM zone 33 and southern hemisphere keep positions", () => {
  const c33 = crossing("z33", "pontoon_bridge", { polyline: line(420000, 5600000, 100, 33) });
  const spec = CV.buildCrossingOverlaySpec({ engineering: { crossings: [c33] } }, { viewerSide: "zsu", pxPerMeter: 1 });
  assert.equal(spec.items.length, 1);
  assert.ok(Math.abs(spec.items[0].center.x - 420000) < 1e-6);
  assert.ok(Math.abs(spec.items[0].center.y + 5600000) < 1e-6);

  const south = crossing("zs", "ferry", {
    side: "zsu",
    position: undefined,
    polyline: [
      { lat: -33.85, lon: 151.20 },
      { lat: -33.851, lon: 151.201 },
    ],
  });
  const s = CV.buildCrossingOverlaySpec({ engineering: { crossings: [south] } }, { viewerSide: "zsu", pxPerMeter: 1 });
  assert.equal(s.items.length, 1);
  assert.ok(Number.isFinite(s.items[0].center.x) && Number.isFinite(s.items[0].center.y));
  assert.ok(s.items[0].center.y < 0, "screen y is negative northing");
  assert.ok(Math.abs(s.items[0].center.x) > 100000);
});

test("mobile circle sizes, selective construction dashes, framing, ford banks and queue anchor", () => {
  for (const type of ["assault_boats", "ferry", "pontoon_bridge", "mechanized_bridge", "western_bridge_layer", "bridge_repair"]) {
    for (const status of ["building", "dismantling"]) {
      const state = { engineering: { crossings: [crossing("m", type, { status, queue: ["a"] })] } };
      for (const [ppm, minDiameter] of [[1, 24], [0.1, 16]]) {
        for (const symbolScale of [1, 0.25]) {
          const it = CV.buildCrossingOverlaySpec(state, { ...OPTS, pxPerMeter: ppm, symbolScale }).items[0];
          const circle = it.prims.find((p) => p.role === "frame");
          assert.ok(circle.r * 2 >= minDiameter, type + " circle at " + ppm);
          assert.ok(circle.dash, type + " dashed outer circle");
          for (const p of it.prims) {
            if (p.role === "axis") assert.ok(p.dash, type + " dashed axis");
            if (p.role === "glyph") {
              assert.ok(!p.dash, type + " solid inner glyph");
              const def = DATA.signs[it.sign].primitives.find((q) => q.role === "glyph");
              const expected = DATA.signs[it.sign].primitives.filter((q) => q.role === "glyph")[it.prims.filter((q) => q.role === "glyph").indexOf(p)] ?? def;
              const pt = p.pts[0];
              assert.ok(Math.abs(Math.hypot(pt.x - it.center.x, pt.y - it.center.y) - Math.hypot(expected.pts[0][0], expected.pts[0][1]) * circle.r) < 0.05);
            }
          }
          const badge = it.labels.find((l) => l.kind === "queue");
          assert.ok(Math.abs(badge.x - (it.center.x + circle.r)) < 0.01);
          assert.ok(Math.abs(badge.y - (it.center.y - circle.r)) < 0.01);
          if (type === "bridge_repair") {
            const frame = it.prims.filter((p) => p.role === "approach");
            assert.equal(frame.length, 2);
            for (const f of frame) {
              assert.equal(f.pts.length, 4);
              assert.ok(Math.abs(f.pts[1].x - f.pts[2].x) < 0.01, "framing runs along the north-south axis");
              assert.ok(Math.abs(f.pts[0].x - it.center.x) > Math.abs(f.pts[1].x - it.center.x), "ends open outward");
            }
            assert.ok((frame[0].pts[1].x - it.center.x) * (frame[1].pts[1].x - it.center.x) < 0);
          }
        }
      }
    }
  }
  for (const type of ["ford", "ford_prep"]) {
    const state = { engineering: { crossings: [crossing("f", type)] } };
    const near = CV.buildCrossingOverlaySpec(state, OPTS).items[0];
    const banks = near.prims.filter((p) => p.role === "bank");
    assert.equal(banks.length, 2);
    for (const b of banks) {
      assert.ok(b.dash);
      assert.ok(Math.abs(b.pts[0].y - b.pts[1].y) < 0.01, "bank runs across the north-south axis");
    }
    assert.equal(CV.buildCrossingOverlaySpec(state, { ...OPTS, pxPerMeter: 0.1 }).items[0].prims.filter((p) => p.role === "bank").length, 0);
    const point = crossing("fp", type, { polyline: undefined, position: { eastingM: 500000, northingM: 5600000, zone: ZONE, hemisphere: "N" } });
    assert.equal(CV.buildCrossingOverlaySpec({ engineering: { crossings: [point] } }, OPTS).items[0].prims.filter((p) => p.role === "bank").length, 0);
  }
});

test("no area-bound constants, randomness or banned abbreviation in own files", () => {
  const files = ["../src/crossing_viz.js", "../data/crossing_signs.json", "./crossing_signs.test.mjs"].map((f) => fs.readFileSync(new URL(f, import.meta.url), "utf8"));
  const banned = "\u0411\u0420\u041e";
  for (const s of files) {
    assert.ok(!s.includes(banned));
    assert.ok(!/Math\.random/.test(s));
    assert.ok(!/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(s));
  }
});
