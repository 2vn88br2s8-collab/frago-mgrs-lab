// Универсальность модулей FragO: другая зона UTM (33) и южное полушарие (56H), без отката к зоне 36.
import { suite, test, assert, summarize } from "./harness.mjs";
import { latLonToUtm, offsetMeters, distanceMeters } from "../src/mgrs.js";
import { createAoGridFrame, setActiveAoGridFrame } from "../src/terrain_dem.js";
import { createGameState } from "../src/turn_engine.js";
import * as FS from "../src/fire_support.js";
import * as API from "../src/fire_mission_api.js";
import * as CF from "../src/concentrated_fire.js";
import * as SF from "../src/sensor_fusion.js";
import * as TO from "../src/tactical_overlays.js";
import * as SM from "../src/smoke_registry.js";
import * as HQ from "../src/higher_hq_reserves.js";
import * as ISTAR from "../src/istar_tasks.js";
import * as COMMS from "../src/comms_ew.js";
import fs from "node:fs";

const AREAS = [
  { name: "zone 33", lat: 52.5200, lon: 13.4050, zone: 33, hemisphere: "N" },
  { name: "south 56H", lat: -33.8688, lon: 151.2093, zone: 56, hemisphere: "S" },
];

function frameOf(area) {
  return createAoGridFrame({ lat: area.lat, lon: area.lon });
}

suite("universal frago modules");

for (const area of AREAS) {
  test(area.name + ": сетка AO совпадает с зоной и полушарием точки", () => {
    const f = frameOf(area);
    const u = latLonToUtm(area.lat, area.lon);
    assert(f.zone === area.zone && f.hemisphere === area.hemisphere, JSON.stringify({ zone: f.zone, h: f.hemisphere }));
    assert(u.zone === area.zone && u.hemisphere === area.hemisphere, "точка");
  });

  test(area.name + ": заявка ОВгП preview/submit и дистанция", () => {
    setActiveAoGridFrame(frameOf(area));
    const origin = { lat: area.lat, lon: area.lon };
    const battery = offsetMeters(origin, 0, -1500);
    const target = offsetMeters(origin, 300, 300);
    const d = distanceMeters(battery, target);
    assert(Math.abs(d - Math.hypot(300, 1800)) < 2, "дистанция " + d);
    const s = createGameState({
      seed: 5, turn: 1, turnDurationMin: 10,
      units: [
        { id: "z1", side: "zsu", position: { lat: origin.lat, lon: origin.lon }, soldiers: [] },
        { id: "r1", side: "rf", position: { lat: target.lat, lon: target.lon }, soldiers: [] },
      ],
    });
    FS.addBattery(s.fireSupport, { id: "zsu_bty_1", side: "zsu", asset: "mortar_120", position: { lat: battery.lat, lon: battery.lon } });
    assert(s.fireSupport.frame && s.fireSupport.frame.zone === area.zone, "сетка батареи " + JSON.stringify(s.fireSupport.frame));
    assert(s.fireSupport.frame.hemisphere === area.hemisphere, "полушарие батареи");
    const pv = API.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: { lat: target.lat, lon: target.lon }, fireMode: "unplanned" });
    assert(pv && pv.ok !== false, "preview " + JSON.stringify(pv && pv.reasons));
    assert(typeof pv.cepM === "number" && pv.cepM > 0, "КВО");
    const sub = API.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: { lat: target.lat, lon: target.lon }, fireMode: "unplanned" });
    assert(sub && sub.ok === true, "submit " + JSON.stringify(sub && (sub.reasons || sub.reason)));
    setActiveAoGridFrame(null);
  });

  test(area.name + ": зона сосредоточенного огня в сетке точки", () => {
    setActiveAoGridFrame(frameOf(area));
    const o = { lat: area.lat, lon: area.lon };
    const verts = [offsetMeters(o, 0, 0), offsetMeters(o, 400, 0), offsetMeters(o, 400, 300), offsetMeters(o, 0, 300)]
      .map((p) => ({ lat: p.lat, lon: p.lon }));
    const st = CF.createFireZonesState({ seed: 3, turn: 0 });
    const z = CF.createFireZone(st, { id: "z1", type: "zso", side: "zsu", vertices: verts });
    const zone = z.zone ?? z;
    assert(zone.centroid.zone === area.zone, "зона центроида " + zone.centroid.zone);
    assert(zone.centroid.hemisphere === area.hemisphere, "полушарие " + zone.centroid.hemisphere);
    assert(Math.abs(zone.areaM2 - 120000) < 1500, "площадь " + zone.areaM2);
    assert(zone.centroid.lat * (area.hemisphere === "S" ? -1 : 1) > 0, "широта центроида " + zone.centroid.lat);
    const local = CF.normalizeCoordinate({ x: 1000, y: 2000 });
    assert(local.zone === area.zone && local.hemisphere === area.hemisphere, "локальные метры берут сетку боя: " + JSON.stringify(local));
    setActiveAoGridFrame(null);
  });

  test(area.name + ": слияние сенсоров описывает точки в зоне боя", () => {
    setActiveAoGridFrame(null);
    const o = { lat: area.lat, lon: area.lon };
    const radar = offsetMeters(o, -3000, 0);
    const launch = offsetMeters(o, 4000, 1500);
    const impact = offsetMeters(o, -500, -200);
    const tr = SF.trackArtilleryShot(
      { radarId: "an_tpq_36", position: { lat: radar.lat, lon: radar.lon }, antennaHeightM: 4 },
      { launchPos: { lat: launch.lat, lon: launch.lon }, impactPos: { lat: impact.lat, lon: impact.lon }, weaponType: "artillery", turn: 3 },
      { env: { elevationAt: () => 0 }, seed: 7 },
    );
    const c = tr.launchZone?.center ?? tr.impactZone?.center;
    assert(c && c.zone === area.zone, "зона центра " + JSON.stringify(c));
    assert(c.hemisphere === area.hemisphere, "полушарие центра " + c.hemisphere);
    assert(Math.abs(c.lat - launch.lat) < 0.2 && Math.abs(c.lon - launch.lon) < 0.3, "центр рядом с вылетом " + c.lat + "," + c.lon);
    const g1 = SF.toGrid({ lat: launch.lat, lon: launch.lon });
    const g2 = SF.toGrid({ lat: impact.lat, lon: impact.lon });
    const gd = Math.hypot(g2.e - g1.e, g2.n - g1.n);
    const dd = distanceMeters(launch, impact);
    assert(Math.abs(gd - dd) < 2, "сетка " + gd + " vs " + dd);
    setActiveAoGridFrame(null);
  });

  test(area.name + ": тактические слои без отката к зоне 36 и без зон локального набора", () => {
    setActiveAoGridFrame(frameOf(area));
    const o = { lat: area.lat, lon: area.lon };
    const p = TO.toOverlayPoint({ lat: o.lat, lon: o.lon });
    const d = TO.describeOverlayPoint(p.x, p.y);
    assert(d.mgrs && String(d.mgrs).startsWith(String(area.zone)), "MGRS " + d.mgrs);
    assert(Math.abs(d.lat - o.lat) < 1e-4 && Math.abs(d.lon - o.lon) < 1e-4, "обратно " + d.lat + "," + d.lon);
    const info = TO.inspectMapPoint({ lat: o.lat, lon: o.lon }, {}, { terrainEnv: { elevationAt: () => 10 } });
    const blob = JSON.stringify(info);
    assert(!/hostomel|гостом/i.test(blob), "нет локального набора в справке");
    // Те же UTM-координаты, что у ангара и леса другого района: в этой зоне их зон быть не должно.
    for (const [x, y] of [[301818, 5609379], [310774, 5609605]]) {
      for (const options of [{}, { terrainEnv: { elevationAt: () => 10 } }, { terrainEnv: { zones: [] } }]) {
        const sameGrid = TO.inspectMapPoint({ x, y }, {}, options);
        assert(sameGrid.landCover.type === "open_field" && sameGrid.landCover.source === "default",
          "перенос чужой зоны: " + JSON.stringify(sameGrid.landCover));
      }
    }
    setActiveAoGridFrame(null);
  });

  test(area.name + ": дым берёт зону точки или сетки боя", () => {
    setActiveAoGridFrame(frameOf(area));
    const o = { lat: area.lat, lon: area.lon };
    const fsState = FS.createFireSupportState({ turn: 1 });
    const byLat = SM.spawnLocalSmokeScreen(fsState, { center: { lat: o.lat, lon: o.lon }, radiusM: 40 });
    assert(byLat.center.zone === area.zone, "lat/lon зона " + byLat.center.zone);
    const u = latLonToUtm(o.lat, o.lon);
    const byUtm = SM.spawnLocalSmokeScreen(fsState, { center: { easting: u.eastingM, northing: u.northingM }, radiusM: 40 });
    assert(byUtm.center.zone === area.zone, "UTM без зоны " + byUtm.center.zone);
    assert((byUtm.center.hemisphere ?? area.hemisphere) === area.hemisphere, "полушарие дыма " + byUtm.center.hemisphere);
    if (byUtm.center.lat !== undefined) assert(byUtm.center.lat * (area.hemisphere === "S" ? -1 : 1) > 0, "широта дыма " + byUtm.center.lat);
    setActiveAoGridFrame(null);
  });

  test(area.name + ": резерв старшего начальника в сетке боя", () => {
    setActiveAoGridFrame(frameOf(area));
    const o = { lat: area.lat, lon: area.lon };
    const st = HQ.createHigherHqState({ side: "zsu", seed: 5 });
    assert(st.frame.zone === area.zone && st.frame.hemisphere === area.hemisphere, "сетка " + JSON.stringify(st.frame));
    const pt = HQ.normalizePoint({ lat: o.lat, lon: o.lon }, st.frame);
    assert(pt.zone === area.zone && pt.hemisphere === area.hemisphere, JSON.stringify(pt));
    assert(Math.abs(pt.lat - o.lat) < 1e-4 && Math.abs(pt.lon - o.lon) < 1e-4, "lat/lon");
    const local = HQ.normalizePoint({ x: 400, y: -200 }, st.frame);
    assert(local.zone === area.zone && local.hemisphere === area.hemisphere, "локальная точка " + JSON.stringify(local));
    const d = Math.hypot(local.x - 400, local.y + 200);
    assert(d < 1, "локальные метры " + d);
    setActiveAoGridFrame(null);
  });

  test(area.name + ": связь и БпЛА без запасной точки 36U", () => {
    setActiveAoGridFrame(frameOf(area));
    const o = { lat: area.lat, lon: area.lon };
    const a = offsetMeters(o, 0, 0);
    const b = offsetMeters(o, 800, 600);
    const d = COMMS.metricDistanceM({ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon });
    assert(Math.abs(d - 1000) < 2, "дистанция связи " + d);
    const local = COMMS.toMetricPosition({ x: 10, y: 20 });
    assert(local.zone === area.zone && local.hemisphere === area.hemisphere, "локальные метры связи " + JSON.stringify(local));
    let threw = false;
    try { ISTAR.addUav(ISTAR.createIstarTasksState ? ISTAR.createIstarTasksState() : { uavs: [], zones: [] }, { typeId: "leleka_100", side: "zsu" }); }
    catch (e) { threw = /площадка/.test(String(e && e.message)); }
    assert(threw, "БпЛА без площадки не ставится в 36U");
    setActiveAoGridFrame(null);
  });
}

test("исходники модулей не содержат запасной зоны 36/37 и якоря Гостомеля", () => {
  const files = [
    "src/concentrated_fire.js", "src/fire_mission_api.js", "src/sensor_fusion.js", "src/istar_tasks.js",
    "src/comms_ew.js", "src/higher_hq_reserves.js", "src/tactical_overlays.js", "src/smoke_registry.js", "src/ai_commander.js",
  ];
  for (const f of files) {
    const src = fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
    assert(!/HOSTOMEL_LEGACY_ANCHOR|HOSTOMEL_TERRAIN_ZONES|36UUB0000000000|36UUB0129709498/.test(src), f);
    assert(!/zone:\s*3[67]\b|=\s*36\b|fallbackZone = 36|\?\? 36\b/.test(src), f + ": зона");
  }
});

const sum = summarize();
for (const x of sum.results) console.log((x.ok ? "PASS " : "FAIL ") + x.suite + " :: " + x.name + (x.ok ? "" : "\n  " + x.error));
console.log("Итого: " + sum.passed + "/" + sum.total);
process.exit(sum.failed ? 1 : 0);
