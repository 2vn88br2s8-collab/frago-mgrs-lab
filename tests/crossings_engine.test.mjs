import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { startCrossingBuild } from "../src/engineering_crossings.js";

const ANCHOR = { lat: 48.5, lon: 24.5 };
const at = (e, n) => { const p = offsetMeters(ANCHOR, e, n); return { lat: p.lat, lon: p.lon }; };
function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}
function engineer(id, side, pos) {
  return {
    id, side, position: pos, engineerType: "engineer", soldiers: squad(side, pos, 3),
    engineeringEquipment: ["earthmoving_tools", "mechanized_bridge_layer", "assault_boats", "bridge_repair_kit"],
    engineeringVehicles: ["engineer_vehicle", "bridge_layer_vehicle", "boat_carrier", "repair_crane"],
  };
}

test("crossing chain order is refused for a non-engineer with a Russian reason", () => {
  const st = TE.createGameState({ seed: 3, aiEnabled: false, units: [
    { id: "z1", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 1) },
  ] });
  const res = TE.enqueueChainedOrder(st, "z1", { type: "crossing", action: "build", crossingType: "mechanized_bridge", position: at(0, 40), widthM: 18 });
  assert.equal(res.ok, true, res.reason);
  TE.resolveTurn(st);
  const text = (st.log || []).map((l) => l.text).join("\n");
  assert.match(text, /инженерн/);
  assert.equal((st.engineering?.crossings || []).length, 0);
});

test("engineer chain order starts a crossing and validation reason is passed through", () => {
  const st = TE.createGameState({ seed: 3, aiEnabled: false, units: [engineer("e1", "zsu", { ...ANCHOR })] });
  const bad = TE.enqueueChainedOrder(st, "e1", { type: "crossing", action: "build", crossingType: "mechanized_bridge", position: at(0, 30) });
  assert.equal(bad.ok, true, bad.reason);
  TE.resolveTurn(st);
  const refused = (st.log || []).map((l) => l.text).join("\n");
  assert.match(refused, /ширин|Не удалось определить ширину/i);

  const st2 = TE.createGameState({ seed: 3, aiEnabled: false, units: [engineer("e1", "zsu", { ...ANCHOR })] });
  const ok = TE.enqueueChainedOrder(st2, "e1", { type: "crossing", action: "build", crossingType: "mechanized_bridge", position: at(0, 30), widthM: 18 });
  assert.equal(ok.ok, true, ok.reason);
  TE.resolveTurn(st2);
  const built = st2.engineering?.crossings || [];
  assert.equal(built.length, 1, JSON.stringify(st2.log?.slice(-5)));
  assert.equal(built[0].status === "building" || built[0].status === "ready", true);
});

test("a unit approaching a ready crossing is queued and listed on it", () => {
  const st = TE.createGameState({ seed: 4, aiEnabled: false, units: [
    engineer("e1", "zsu", { ...ANCHOR }),
    { id: "z1", side: "zsu", position: at(0, -20), vehicleProfileId: "btr80", soldiers: squad("zsu", at(0, -20), 8) },
  ] });
  const started = startCrossingBuild(st, "e1", { type: "mechanized_bridge", position: { ...ANCHOR }, widthM: 18 });
  assert.equal(started.ok, true, started.reasonRu);
  const c = st.engineering.crossings[0];
  c.status = "ready";
  c.progressMin = c.totalBuildMin;
  TE.setUnitRoute(st, "z1", [at(0, 80)]);
  let sawQueue = false;
  let sawOn = false;
  for (let i = 0; i < 4; i++) {
    TE.resolveTurn(st);
    const crossing = st.engineering.crossings[0];
    if ((crossing.queue || []).includes("z1")) sawQueue = true;
    if ((crossing.unitsOnCrossing || []).includes("z1")) sawOn = true;
    if ((st.log || []).some((l) => String(l.text || "").includes("ожидание переправы") && String(l.text || "").includes("z1"))) sawQueue = true;
  }
  const crossing = st.engineering.crossings[0];
  assert.ok(sawQueue, "unit was queued at the crossing");
  assert.ok(sawOn, JSON.stringify({ queue: crossing.queue, on: crossing.unitsOnCrossing, transit: st.units.find((u) => u.id === "z1").crossingTransit }));
});
