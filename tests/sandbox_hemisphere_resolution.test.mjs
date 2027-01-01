import test from "node:test";
import assert from "node:assert/strict";
import { worldPos } from "../src/logistics_economy.js";
import { toMetricPoint } from "../src/victory.js";
import { latLonToUtm, setActiveFrameHemisphere, describePosition } from "../src/mgrs.js";
import { setActiveAoGridFrame } from "../src/terrain_dem.js";

function withoutFrame(fn) {
  setActiveAoGridFrame(null);
  setActiveFrameHemisphere(null);
  try { fn(); }
  finally {
    setActiveAoGridFrame(null);
    setActiveFrameHemisphere(null);
  }
}

test("logistics_economy: координаты easting/northing не считают отсутствующее полушарие северным", () => {
  withoutFrame(() => {
    for (const [lat, lon] of [[50.5, 30.2], [-33.9, 18.4]]) {
      const u = latLonToUtm(lat, lon);
      const base = { zone: u.zone, easting: u.eastingM, northing: u.northingM };
      const explicit = worldPos({ ...base, hemisphere: u.hemisphere });
      assert.ok(Math.abs(explicit.lat - lat) < 1e-5);
      assert.deepEqual(worldPos({ ...base, lat }), explicit);
      assert.throws(() => worldPos(base), RangeError);
      assert.throws(() => worldPos({ ...base, hemisphere: null }), RangeError);
      assert.throws(() => worldPos({ ...base, hemisphere: "X" }), RangeError);

      const mgrs = describePosition({ lat, lon }).mgrs;
      assert.deepEqual(worldPos({ ...base, mgrs }), explicit);
    }
  });
});

test("logistics_economy: без полушария и широты используется заданная сетка боя", () => {
  withoutFrame(() => {
    const u = latLonToUtm(-33.9, 18.4);
    const base = { zone: u.zone, easting: u.eastingM, northing: u.northingM };
    setActiveFrameHemisphere("S");
    const p = worldPos(base);
    assert.equal(p.utm.hemisphere, "S");
    assert.ok(Math.abs(p.lat + 33.9) < 1e-5);
    assert.equal(worldPos({ ...base, hemisphere: "N" }).utm.hemisphere, "N");
  });
});

test("victory: отсутствующее полушарие определяется по широте или контексту, иначе ошибка", () => {
  withoutFrame(() => {
    for (const [lat, lon] of [[50.5, 30.2], [-33.9, 18.4]]) {
      const u = latLonToUtm(lat, lon);
      const base = { zone: u.zone, eastingM: u.eastingM, northingM: u.northingM };
      assert.equal(toMetricPoint({ ...base, lat }).hemisphere, u.hemisphere);
      assert.equal(toMetricPoint({ ...base, hemisphere: u.hemisphere }).hemisphere, u.hemisphere);
      assert.throws(() => toMetricPoint(base), RangeError);
      assert.equal(toMetricPoint(base, { kind: "utm", zone: u.zone, hemisphere: u.hemisphere, e: u.eastingM, n: u.northingM }).hemisphere, u.hemisphere);
    }
  });
});
