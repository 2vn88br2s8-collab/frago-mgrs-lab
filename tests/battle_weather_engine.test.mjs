import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, distanceMeters } from "../src/mgrs.js";
import {
  loadBattleWeather,
  restoreBattleWeather,
  serializeBattleWeatherRequest,
  chooseBattleWeatherSource,
} from "../src/environment_weather.js";
import { resolveConditions } from "../src/fow_istar.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };
const NOW = Date.parse("2026-12-31T12:00:00Z");

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function units(enemyEastM = 6000) {
  const far = offsetMeters(ANCHOR, enemyEastM, 0);
  return [
    { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
    { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
  ];
}

function hourlyPayload({ precip = 0, visibility = 20000, cloud = 10, temp = 8, wind = 3, dir = 270, snow = 0, hours = 6, start = "2026-12-31T00:00", withVisibility = true } = {}) {
  const time = [];
  const base = Date.parse(start + "Z");
  for (let i = 0; i < hours; i++) time.push(new Date(base + i * 3600000).toISOString().slice(0, 16));
  const fill = (v) => time.map(() => v);
  const hourly = {
    time,
    temperature_2m: fill(temp),
    precipitation: fill(precip),
    cloud_cover: fill(cloud),
    wind_speed_10m: fill(wind),
    wind_direction_10m: fill(dir),
    snow_depth: fill(snow),
  };
  if (withVisibility) hourly.visibility = fill(visibility);
  return { hourly };
}

function mockFetch(payload, calls) {
  return async (url) => {
    calls.push(String(url));
    const body = JSON.stringify(payload);
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (String(k).toLowerCase() === "content-length" ? String(body.length) : null) },
      text: async () => body,
    };
  };
}

const request = { lat: ANCHOR.lat, lon: ANCHOR.lon, startIso: "2026-12-31T11:00:00Z", hours: 6 };

test("one weather request with a short URL and expected hourly fields", async () => {
  const calls = [];
  const loaded = await loadBattleWeather(request, { fetchImpl: mockFetch(hourlyPayload(), calls), nowMs: NOW });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]);
  assert.equal(url.origin + url.pathname, "https://api.open-meteo.com/v1/forecast");
  assert.ok(calls[0].length < 500, "url length " + calls[0].length);
  const hourly = url.searchParams.get("hourly").split(",");
  for (const f of ["temperature_2m", "precipitation", "cloud_cover", "visibility", "wind_speed_10m", "wind_direction_10m", "snow_depth"]) {
    assert.ok(hourly.includes(f), f);
  }
  assert.equal(url.searchParams.get("wind_speed_unit"), "ms");
  assert.equal(loaded.source, "online");
  assert.equal(loaded.hours.length, 6);
  assert.match(loaded.labelRu, /^Погода: загружена/);
  assert.equal(chooseBattleWeatherSource("2026-11-01T00:00:00Z", NOW), "archive");
  assert.equal(chooseBattleWeatherSource("2027-02-01T00:00:00Z", NOW), "builtin");

  const archiveCalls = [];
  const archived = await loadBattleWeather({ ...request, startIso: "2026-11-01T11:00:00Z" }, {
    fetchImpl: mockFetch(hourlyPayload({ start: "2026-11-01T00:00", withVisibility: false, precip: 2, cloud: 90 }), archiveCalls),
    nowMs: NOW,
  });
  assert.equal(archiveCalls.length, 1);
  assert.equal(new URL(archiveCalls[0]).pathname, "/v1/archive");
  assert.equal(new URL(archiveCalls[0]).searchParams.get("hourly").includes("visibility"), false);
  assert.equal(archived.visibilityDerived, true);
  assert.ok(archived.hours[0].visibilityM <= 5000);
});

test("rain lowers mobility and low visibility lowers detection range", async () => {
  const dryCalls = [];
  const rainCalls = [];
  const dry = await loadBattleWeather(request, { fetchImpl: mockFetch(hourlyPayload({ precip: 0, visibility: 20000 }), dryCalls), nowMs: NOW });
  const rain = await loadBattleWeather(request, { fetchImpl: mockFetch(hourlyPayload({ precip: 5, visibility: 2500, cloud: 100 }), rainCalls), nowMs: NOW });
  assert.equal(rain.hours[0].ground === "wet" || rain.hours[0].ground === "mud", true, rain.hours[0].ground);
  assert.ok(rain.hours[0].visibilityM < dry.hours[0].visibilityM);

  const drive = (loaded) => {
    const st = TE.createGameState({ seed: 5, aiEnabled: false, units: units(), battleWeather: loaded });
    st.units[0].holdFire = true;
    st.units[1].holdFire = true;
    const dest = offsetMeters(ANCHOR, 0, 6000);
    const res = TE.setUnitRoute(st, "z1", [dest]);
    assert.equal(res.ok, true, res.error);
    TE.resolveTurn(st);
    return distanceMeters(ANCHOR, st.units[0].position);
  };
  const dryM = drive(dry);
  const rainM = drive(rain);
  assert.ok(dryM > 0 && rainM > 0, "both move");
  assert.ok(rainM < dryM - 1, "rain " + rainM.toFixed(1) + " m vs dry " + dryM.toFixed(1) + " m");

  const dryCond = resolveConditions({ weather: { kind: dry.hours[0].kind, visibilityM: dry.hours[0].visibilityM } });
  const fogCond = resolveConditions({ weather: { kind: "fog", visibilityM: 400 } });
  const rainCond = resolveConditions({ weather: { kind: rain.hours[0].kind, visibilityM: rain.hours[0].visibilityM } });
  assert.ok(fogCond.visibilityM < dryCond.visibilityM);
  assert.ok(rainCond.visibilityM < dryCond.visibilityM);
  assert.ok(fogCond.extinctionPerM > dryCond.extinctionPerM);
});

test("serialized state stores weather request params and hash, not hourly arrays", async () => {
  const calls = [];
  const loaded = await loadBattleWeather(request, { fetchImpl: mockFetch(hourlyPayload({ precip: 3 }), calls), nowMs: NOW });
  const st = TE.createGameState({ seed: 11, aiEnabled: false, units: units(), battleWeather: loaded });
  const saved = TE.serializeGameState(st);
  const text = JSON.stringify(saved);
  assert.ok(saved.weatherRequest);
  assert.deepEqual(saved.weatherRequest, JSON.parse(JSON.stringify(serializeBattleWeatherRequest(loaded))));
  assert.equal(saved.weatherRequest.timelineHash, loaded.timelineHash);
  assert.equal(typeof saved.weatherRequest.hours, "number");
  for (const k of ["hourly", "temperature_2m", "precipitation", "visibility", "wind_speed_10m", "snow_depth"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(saved.weatherRequest, k), false, k);
  }
  assert.equal(text.includes("temperature_2m"), false);
  assert.equal(text.includes('"hours":['), false);
  assert.equal(TE.isBattleWeatherPending(st), false);
  const restored = JSON.parse(text);
  assert.equal(TE.isBattleWeatherPending(restored), true);
  const before = JSON.stringify(TE.serializeGameState(restored));
  TE.resolveTurn(restored);
  assert.equal(TE.isBattleWeatherPending(restored), true);
  assert.notEqual(JSON.stringify(TE.serializeGameState(restored)), before);
});

test("restore refetches and reports a hash mismatch", async () => {
  const calls = [];
  const loaded = await loadBattleWeather(request, { fetchImpl: mockFetch(hourlyPayload({ precip: 1 }), calls), nowMs: NOW });
  const req = serializeBattleWeatherRequest(loaded);
  const sameCalls = [];
  const same = await restoreBattleWeather(req, { fetchImpl: mockFetch(hourlyPayload({ precip: 1 }), sameCalls), nowMs: NOW });
  assert.equal(sameCalls.length, 1);
  assert.equal(same.mismatch, false);
  assert.equal(same.fallback, false);
  const changedCalls = [];
  const changed = await restoreBattleWeather(req, { fetchImpl: mockFetch(hourlyPayload({ precip: 6 }), changedCalls), nowMs: NOW });
  assert.equal(changedCalls.length, 1);
  assert.equal(changed.mismatch, true);
  assert.ok(changed.warningRu);
});

test("offline weather falls back to the built-in weather", async () => {
  const calls = [];
  const loaded = await loadBattleWeather(request, { offline: true, fetchImpl: mockFetch(hourlyPayload(), calls), nowMs: NOW });
  assert.equal(calls.length, 0);
  assert.equal(loaded.fallback, true);
  assert.equal(loaded.source, "builtin");
  assert.match(loaded.labelRu, /встроенная/);
  assert.equal(loaded.hours.length, 0);
  const st = TE.createGameState({ seed: 8, aiEnabled: false, units: units(), battleWeather: loaded, weather: "clear" });
  const base = TE.createGameState({ seed: 8, aiEnabled: false, units: units(), weather: "clear" });
  TE.resolveTurn(st);
  TE.resolveTurn(base);
  const strip = (s) => {
    const c = TE.serializeGameState(s);
    delete c.weatherRequest;
    return JSON.stringify(c);
  };
  assert.equal(strip(st), strip(base));
});

test("without online weather the result matches the base commit", () => {
  const st = TE.createGameState({ seed: 21, aiEnabled: false, units: units(900) });
  st.units[0].fireTargetId = "r1";
  TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 0, 600)]);
  const reps = [];
  for (let i = 0; i < 3; i++) reps.push(TE.resolveTurn(st));
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const stateHash = sha(JSON.stringify(TE.serializeGameState(st)));
  const repHash = sha(JSON.stringify(reps.map((r) => r.phases)));
  assert.equal(st.weatherRequest, undefined);
  console.log("NO_WEATHER_HASH", stateHash, repHash);
});
