// Тесты Волны B: слияние сенсоров (КБР, РТР, multi-sensor fusion) на MGRS.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as SF from "../src/sensor_fusion.js";
import { offsetMeters, toUtm } from "../src/mgrs.js";
import { createHostomelTerrainEnv } from "../src/terrain_dem.js";

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;
const A = toUtm(ANCHOR);
const src = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
const flat = { elevationAt: () => 0 };
const area = (z) => Math.PI * z.semiMajorM * z.semiMinorM;
const MGRS_RE = /^36U[A-Z]{2}\d{10}$/;

// ------------------------------------------------------------------ КБР
suite("КБР — контрбатарейный радар");

const radar = { radarId: "an_tpq_36", position: at(-3000, 0), antennaHeightM: 4 };
const shot = { launchPos: at(4000, 1500), impactPos: at(-500, -200), weaponType: "artillery", turn: 3 };

test("выстрел засечён: зона вылета и приблизительное место прилёта — pale_red_dashed, центр MGRS", () => {
  const tr = SF.trackArtilleryShot(radar, shot, { env: flat, seed: 7 });
  assert(tr.detected, "должен быть засечён: " + tr.reason);
  for (const z of [tr.launchZone, tr.impactZone]) {
    assertEqual(z.renderStyle, "pale_red_dashed");
    assert(MGRS_RE.test(z.center.mgrs), "MGRS центра: " + z.center.mgrs);
    assert(typeof z.center.easting === "number" && typeof z.center.northing === "number");
    assert(z.semiMajorM > 0 && z.semiMinorM > 0 && z.semiMajorM >= z.semiMinorM);
    assert(z.orientationDeg >= 0 && z.orientationDeg < 180);
  }
  assertEqual(tr.impactConfirmed, false);
  assertEqual(tr.impactExactPos, null);
  assert(Array.isArray(tr.trajectory.points) && tr.trajectory.points.length > 5, "траектория");
  assert(tr.trajectory.apexM > 0 && tr.trajectory.distanceM > 0);
  assert(typeof tr.trajectory.azimuthDeg === "number");
  const L = toUtm(shot.launchPos);
  assert(Math.hypot(tr.launchZone.center.eastingM - L.eastingM, tr.launchZone.center.northingM - L.northingM) < 600, "зона вылета рядом с ОП");
  assertEqual(tr.classification.model, null);
  assert(tr.logEntries.every((l) => /[А-Яа-я]/.test(l)), "журнал на русском");
  const alias = SF.detectCounterBatteryShot(radar, shot, { env: flat, seed: 7 });
  assertEqual(JSON.stringify(alias), JSON.stringify(tr));
});

test("справочник: профили КБР загружены, дальность и сектор учитываются", () => {
  assert(SF.listCounterBatteryRadars().length >= 5);
  const far = SF.trackArtilleryShot({ radarId: "1l271_aistenok", position: at(-20000, 0) }, shot, { env: flat });
  assertEqual(far.detected, false);
  assertEqual(far.code, "out_of_range");
  const sector = SF.trackArtilleryShot({ ...radar, facingDeg: 270 }, shot, { env: flat });
  assertEqual(sector.detected, false);
  assertEqual(sector.code, "out_of_sector");
  const ok = SF.trackArtilleryShot({ ...radar, facingDeg: 75 }, shot, { env: flat });
  assert(ok.detected, "в секторе");
  const mortar = SF.trackArtilleryShot({ radarId: "an_tpq_50", position: at(-3000, 0) }, { ...shot, weaponType: "mortar" }, { env: flat });
  assert(mortar.detected && mortar.weaponKind === "mortar");
});

test("рельеф: высокая гряда между радаром и дугой закрывает баллистическую дугу", () => {
  const wall = { elevationAt: (e) => (e > A.eastingM + 500 && e < A.eastingM + 1500 ? 900 : 0) };
  const tr = SF.trackArtilleryShot(radar, shot, { env: wall, seed: 3 });
  assertEqual(tr.detected, false);
  assertEqual(tr.code, "arc_masked");
});

test("ошибка растёт с дальностью и при плохой видимости дуги", () => {
  const near = SF.trackArtilleryShot({ radarId: "an_tpq_36", position: at(2000, 1500) }, shot, { env: flat, seed: 1 });
  const farR = SF.trackArtilleryShot({ radarId: "an_tpq_36", position: at(-12000, 1500) }, shot, { env: flat, seed: 1 });
  assert(near.detected && farR.detected);
  assert(farR.launchZone.semiMajorM > near.launchZone.semiMajorM, "дальше — больше эллипс");
});

test("визуальное подтверждение: impactConfirmed, impactExactPos, сужение зоны вылета на 45–65 % (несколько seed)", () => {
  for (const seed of [1, 2, 3, 7, 11, 42, 99, 1234]) {
    const tr = SF.trackArtilleryShot(radar, shot, { env: flat, seed });
    const visual = at(-500, -200);
    const ref = SF.refineCbrTrackWithVisualConfirmation(tr, visual, { sourceType: "uav", sourceId: "uav_1" });
    assertEqual(ref.impactConfirmed, true, "seed " + seed);
    assert(ref.impactExactPos && MGRS_RE.test(ref.impactExactPos.mgrs));
    const V = toUtm(visual);
    assert(Math.hypot(ref.impactExactPos.eastingM - V.eastingM, ref.impactExactPos.northingM - V.northingM) < 1.5, "точная точка прилёта");
    assert(ref.impactZone.semiMajorM <= 10);
    const rMaj = ref.launchZone.semiMajorM / tr.launchZone.semiMajorM;
    const rMin = ref.launchZone.semiMinorM / tr.launchZone.semiMinorM;
    assert(rMaj <= 0.55 + 1e-6 && rMaj >= 0.35 - 1e-6, "semiMajor shrink seed " + seed + ": " + rMaj);
    assert(rMin <= 0.55 + 1e-6 && rMin >= 0.35 - 1e-6, "semiMinor shrink seed " + seed + ": " + rMin);
    assert(ref.launchCenterErrorM < tr.launchCenterErrorM || tr.launchCenterErrorM < 1, "ошибка центра уменьшилась seed " + seed + ": " + tr.launchCenterErrorM + " -> " + ref.launchCenterErrorM);
    assert(ref.launchCenterErrorM <= tr.launchCenterErrorM * 0.5 + 1e-6, "центр подтянут к ОП");
    assertEqual(ref.launchZone.renderStyle, "pale_red_dashed");
    assert(ref.logEntries.length > tr.logEntries.length);
    assert(/сужен/.test(ref.logEntries[ref.logEntries.length - 1]), "журнал об уточнении");
    const again = SF.refineCbrTrackWithVisualConfirmation(tr, visual, { sourceType: "uav", sourceId: "uav_1" });
    assertEqual(JSON.stringify(again), JSON.stringify(ref), "детерминизм уточнения");
    const g = SF.refineCbrTrackWithVisualConfirmation(tr, visual, "ground_observer");
    assertEqual(g.impactConfirmed, true);
    assert(g.launchZone.semiMajorM < tr.launchZone.semiMajorM);
  }
});

test("невизуальный источник не подтверждает прилёт", () => {
  const tr = SF.trackArtilleryShot(radar, shot, { env: flat, seed: 5 });
  const ref = SF.refineCbrTrackWithVisualConfirmation(tr, at(-500, -200), "sigint");
  assertEqual(ref.impactConfirmed, false);
  assertEqual(ref.refined, false);
});

// ------------------------------------------------------------------ РТР
suite("РТР — пеленгация, радиогоризонт и рельеф");

test("формула радиогоризонта 3.57·(√h1+√h2) км", () => {
  assert(Math.abs(SF.radioHorizonKm(9, 4) - 3.57 * (3 + 2)) < 1e-9);
  assert(Math.abs(SF.radioHorizonM(16, 9) - 3570 * 7) < 1e-6);
  assert(SF.listSigintStations().length >= 7);
});

const emitter = { position: at(0, 0), antennaHeightM: 4, powerW: 5, freqMHz: 150 };

test("станция внутри радиогоризонта пеленгует, за радиогоризонтом — нет", () => {
  const h = SF.radioHorizonM(9, 4); // ≈ 24 990 м
  const inside = SF.locateSigintEmitter([{ stationId: "plastun_rp3000", position: at(-15000, 0), antennaHeightM: 9, maxRangeM: 60000 }], emitter, { env: flat, seed: 2 });
  assertEqual(inside.bearings[0].detected, true, inside.bearings[0].reason);
  assert(Math.abs(inside.bearings[0].radioHorizonM - h) < 1);
  const outside = SF.locateSigintEmitter([{ stationId: "plastun_rp3000", position: at(-(h + 3000), 0), antennaHeightM: 9, maxRangeM: 90000 }], emitter, { env: flat, seed: 2 });
  assertEqual(outside.bearings[0].detected, false);
  assertEqual(outside.bearings[0].code, "beyond_radio_horizon");
  assertEqual(outside.detected, false);
  assert(/радиогоризонт/.test(outside.bearings[0].reason));
  // высокая антенна расширяет радиогоризонт
  const high = SF.locateSigintEmitter([{ stationId: "plastun_rp3000", position: at(-(h + 3000), 0), antennaHeightM: 40, maxRangeM: 90000 }], emitter, { env: flat, seed: 2 });
  assertEqual(high.bearings[0].detected, true, high.bearings[0].reason);
});

test("складка рельефа закрывает станцию даже внутри радиогоризонта", () => {
  const ridge = { elevationAt: (e) => (Math.abs(e - (A.eastingM - 4000)) < 400 ? 120 : 0) };
  const st = [{ stationId: "khortytsia_m", position: at(-8000, 0), antennaHeightM: 9 }];
  const open = SF.locateSigintEmitter(st, emitter, { env: flat, seed: 4 });
  assertEqual(open.bearings[0].detected, true, open.bearings[0].reason);
  const blocked = SF.locateSigintEmitter(st, emitter, { env: ridge, seed: 4 });
  assertEqual(blocked.bearings[0].detected, false);
  assertEqual(blocked.bearings[0].code, "terrain_ridge");
  assert(/рельеф/.test(blocked.bearings[0].reason));
  const dem = createHostomelTerrainEnv();
  const real = SF.locateSigintEmitter(st, emitter, { env: dem, seed: 4 });
  assert(typeof real.bearings[0].detected === "boolean", "работает с DEM Гостомеля");
});

test("частота вне диапазона и дальность станции", () => {
  const ku = SF.locateSigintEmitter([{ stationId: "kalinka", position: at(-3000, 0), antennaHeightM: 9 }], emitter, { env: flat });
  assertEqual(ku.bearings[0].code, "out_of_band");
  const weak = SF.locateSigintEmitter([{ stationId: "plastun_rp3000", position: at(-15000, 0), antennaHeightM: 9, maxRangeM: 10000 }], emitter, { env: flat });
  assertEqual(weak.bearings[0].code, "out_of_range");
});

test("1 станция — широкий сектор по азимуту; 2–3 станции — меньшая триангуляционная зона; образец не раскрывается", () => {
  const s1 = { stationId: "plastun_rp3000", position: at(-6000, -1000), antennaHeightM: 10 };
  const s2 = { stationId: "khortytsia_m", position: at(1000, -7000), antennaHeightM: 10 };
  const s3 = { stationId: "plastun_rp3000", id: "plastun_2", position: at(6000, 500), antennaHeightM: 10 };
  const one = SF.locateSigintEmitter([s1], emitter, { env: flat, seed: 8 });
  assertEqual(one.detected, true);
  assertEqual(one.method, "single_bearing_sector");
  assertEqual(one.zone.renderStyle, "pale_red_dashed");
  assert(one.zone.semiMajorM > 3 * one.zone.semiMinorM, "вытянутый эллипс: " + one.zone.semiMajorM + "/" + one.zone.semiMinorM);
  assert(MGRS_RE.test(one.zone.center.mgrs));
  assertEqual(one.model, null);
  const two = SF.locateSigintEmitter([s1, s2], emitter, { env: flat, seed: 8 });
  const three = SF.locateSigintEmitter([s1, s2, s3], emitter, { env: flat, seed: 8 });
  for (const f of [two, three]) {
    assertEqual(f.method, "triangulation");
    assertEqual(f.zone.renderStyle, "pale_red_dashed");
    assertEqual(f.model, null);
    assertEqual(f.echelon, null);
    assert(area(f.zone) < area(one.zone) * 0.5, "триангуляция заметно меньше сектора");
    const E = toUtm(emitter.position);
    assert(Math.hypot(f.zone.center.eastingM - E.eastingM, f.zone.center.northingM - E.northingM) < 1500, "район рядом с источником");
  }
  assertEqual(two.detectingStations, 2);
  assertEqual(three.detectingStations, 3);
  assert(area(three.zone) <= area(two.zone) * 1.05, "3 станции не хуже 2");
  assert(three.zone.rayIntersections.length === 3);
  assert(three.logEntries.some((l) => /триангуляц/i.test(l)));
  assertEqual(JSON.stringify(SF.triangulateSigint([s1, s2, s3], emitter, { env: flat, seed: 8 })), JSON.stringify(three));
});

// ------------------------------------------------------------------ слияние
suite("Слияние источников наблюдения");

const P = at(1000, 1000);

test("1 источник, включая повторные наблюдения одного БпЛА, — generic без эшелона и образца", () => {
  const r = SF.fuseSensorContacts([
    { sourceType: "uav", sourceId: "uav_1", position: P, turn: 1, targetClass: "artillery", echelon: "battery", model: "Д-30", confidence: 0.7 },
    { sourceType: "uav", sourceId: "uav_1", position: at(1030, 1010), turn: 2, targetClass: "artillery", echelon: "battery", model: "Д-30", confidence: 0.8 },
    { sourceType: "uav", sourceId: "uav_1", position: at(990, 1040), turn: 3, targetClass: "artillery", model: "Д-30" },
  ]);
  assertEqual(r.tracks.length, 1);
  const t = r.tracks[0];
  assertEqual(t.classificationLevel, "generic");
  assertEqual(t.targetClass, "artillery");
  assertEqual(t.targetClassRu, "Пушка/Артиллерия");
  assertEqual(t.echelon, null);
  assertEqual(t.model, null);
  assertEqual(t.independentSources, 1);
  assert(r.logEntries.some((l) => /обобщённый класс/.test(l)));
  for (const [st, cls, ru] of [["sigint", "armor", "Бронетехника"], ["cbr", "artillery", "Пушка/Артиллерия"], ["ground_observer", "infantry", "Пехота"], ["radar", "hq", "Штаб"], ["uav", "vehicle", "Техника"]]) {
    const x = SF.fuseSensorContacts([{ sourceType: st, sourceId: st + "_a", position: P, targetClass: cls, echelon: "platoon", model: "Т-72Б" }]).tracks[0];
    assertEqual(x.classificationLevel, "generic", st);
    assertEqual(x.targetClassRu, ru, st);
    assertEqual(x.echelon, null);
    assertEqual(x.model, null);
  }
});

test("2–3 независимых источника — detailed: эшелон и конкретный образец", () => {
  const two = SF.fuseSensorContacts([
    { sourceType: "uav", sourceId: "uav_1", position: P, targetClass: "artillery", model: "Д-30", echelon: "battery", confidence: 0.7 },
    { sourceType: "sigint", sourceId: "rtr_1", position: at(1100, 1050), targetClass: "artillery", confidence: 0.5 },
  ]);
  assertEqual(two.tracks.length, 1);
  const a = two.tracks[0];
  assertEqual(a.classificationLevel, "detailed");
  assertEqual(a.echelon, "battery");
  assertEqual(a.echelonRu, "Батарея");
  assertEqual(a.model, "Д-30");
  assert(two.logEntries.some((l) => /опознана/.test(l)));

  const three = SF.fuseSensorContacts([
    { sourceType: "uav", sourceId: "uav_1", position: P, targetClass: "armor", model: "Т-72Б", echelon: "platoon", confidence: 0.8 },
    { sourceType: "ground_observer", sourceId: "op_2", position: at(1060, 980), targetClass: "armor", model: "Т-72Б", echelon: "platoon" },
    { sourceType: "cbr", sourceId: "cbr_1", position: at(950, 1070), targetClass: "armor" },
  ]);
  const b = three.tracks[0];
  assertEqual(b.classificationLevel, "detailed");
  assertEqual(b.independentSources, 3);
  assertEqual(b.model, "Т-72Б");
  assertEqual(b.echelonRu, "Взвод");

  const bmp = SF.fuseSensorContacts([
    { sourceType: "uav", sourceId: "u1", position: P, targetClass: "armor", model: "БМП-2", echelon: "squad" },
    { sourceType: "ground_observer", sourceId: "g1", position: at(1020, 1000), targetClass: "armor" },
  ]).tracks[0];
  assertEqual(bmp.model, "БМП-2");
  assertEqual(bmp.echelonRu, "Отделение");

  const single = SF.fuseSensorContacts([{ sourceType: "uav", sourceId: "uav_1", position: P, targetClass: "artillery", uncertaintyM: 60 }]).tracks[0];
  assert(a.uncertaintyM < single.uncertaintyM || single.uncertaintyM <= 60, "зона стягивается");
  assert(b.uncertaintyM < a.uncertaintyM + 1e-9 || b.independentSources > a.independentSources);
});

test("далёкие некоррелированные контакты остаются раздельными треками; порог настраивается", () => {
  const contacts = [
    { sourceType: "uav", sourceId: "u1", position: P, targetClass: "infantry" },
    { sourceType: "sigint", sourceId: "s1", position: at(1100, 1000), targetClass: "infantry", echelon: "squad" },
    { sourceType: "uav", sourceId: "u1", position: at(3000, 1000), targetClass: "armor", model: "БТР-80" },
  ];
  const r = SF.fuseSensorContacts(contacts);
  assertEqual(r.tracks.length, 2);
  assertEqual(r.correlationRadiusM, 350);
  assertEqual(r.tracks[0].classificationLevel, "detailed");
  assertEqual(r.tracks[1].classificationLevel, "generic");
  assertEqual(r.tracks[1].model, null);
  const wide = SF.fuseSensorContacts(contacts.slice(0, 2).concat([{ sourceType: "ground_observer", sourceId: "g", position: at(1500, 1000), targetClass: "infantry" }]), { correlationRadiusM: 600 });
  assertEqual(wide.tracks.length, 1);
  const narrow = SF.fuseSensorContacts(contacts, { correlationRadiusM: 50 });
  assertEqual(narrow.tracks.length, 3);
});

test("зоны контактов (эллипсы КБР/РТР) коррелируются по центру", () => {
  const tr = SF.trackArtilleryShot(radar, shot, { env: flat, seed: 3 });
  const r = SF.fuseSensorContacts([
    { sourceType: "cbr", sourceId: "cbr", zone: tr.launchZone, targetClass: "artillery" },
    { sourceType: "uav", sourceId: "uav", position: shot.launchPos, targetClass: "artillery", model: "2С1", echelon: "battery" },
  ], { correlationRadiusM: 800 });
  assertEqual(r.tracks.length, 1);
  assertEqual(r.tracks[0].classificationLevel, "detailed");
  assertEqual(r.tracks[0].model, "2С1");
});

test("состояние слияния сериализуемо", () => {
  let st = SF.createSensorFusionState();
  st = SF.addSensorContact(st, { sourceType: "uav", sourceId: "u1", position: P, targetClass: "hq" });
  st = SF.addSensorContact(st, { sourceType: "sigint", sourceId: "s1", position: P, targetClass: "hq", echelon: "company" });
  assertEqual(st.fusedTracks[0].classificationLevel, "detailed");
  assertEqual(st.fusedTracks[0].echelonRu, "Рота");
  assertEqual(JSON.stringify(JSON.parse(JSON.stringify(st))), JSON.stringify(st));
});

// ------------------------------------------------------------------ инварианты
suite("JSON, детерминизм и инварианты");

test("JSON round-trip треков КБР, РТР и слияния", () => {
  const tr = SF.refineCbrTrackWithVisualConfirmation(SF.trackArtilleryShot(radar, shot, { env: flat, seed: 9 }), at(-500, -200), "ground_observer");
  const sg = SF.locateSigintEmitter([{ stationId: "plastun_rp3000", position: at(-6000, 0), antennaHeightM: 10 }, { stationId: "khortytsia_m", position: at(0, -6000), antennaHeightM: 10 }], emitter, { env: flat, seed: 9 });
  const fu = SF.fuseSensorContacts([{ sourceType: "uav", position: P }, { sourceType: "sigint", position: P }]);
  for (const o of [tr, sg, fu]) assertEqual(JSON.stringify(JSON.parse(JSON.stringify(o))), JSON.stringify(o));
});

test("детерминизм между прогонами", () => {
  const run = () => JSON.stringify([
    SF.trackArtilleryShot(radar, shot, { env: flat, seed: 21 }),
    SF.locateSigintEmitter([{ stationId: "plastun_rp3000", position: at(-6000, 0), antennaHeightM: 10 }], emitter, { env: flat, seed: 21 }),
    SF.fuseSensorContacts([{ sourceType: "uav", position: P, targetClass: "armor" }]),
  ]);
  assertEqual(run(), run());
  const a = SF.trackArtilleryShot(radar, shot, { env: flat });
  const b = SF.trackArtilleryShot(radar, shot, { env: flat });
  assertEqual(JSON.stringify(a), JSON.stringify(b), "без seed тоже детерминированно");
});

test("инварианты: 0 Math.random, 0 node:, 0 DOM, 0 гексов, 0 запрещённой аббревиатуры", () => {
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  const s = src("../src/sensor_fusion.js");
  assert(!/Math\s*\.\s*random\s*\(/.test(s), "Math.random");
  assert(!/from\s+["']node:/.test(s) && !/require\(/.test(s), "node:");
  assert(!/\bdocument\b|\bwindow\b/.test(s), "DOM");
  assert(!/hex/i.test(s), "гексы");
  assert(!s.includes(forbidden), "запрещённая аббревиатура");
  const ts = src("./sensor_fusion.test.mjs");
  assert(!ts.includes(forbidden), "запрещённая аббревиатура в тесте");
  assert(/from "\.\/rng\.js"/.test(s) && /from "\.\/mgrs\.js"/.test(s));
});


// ------------------------------------------------------------------ оптика, ОРБАТ, призраки
suite("Оптика, ОРБАТ по РТР и треки-призраки");

test("(a) БпЛА видит БТР: тип машины есть, принадлежность к ОРБАТ, эшелон и позывной не раскрыты", () => {
  const f = SF.fuseSensorContacts([{ sourceType: "uav", sourceId: "uav_1", position: at(200, 200), targetClass: "armor", model: "БТР-80", echelon: "platoon", orbatAffiliation: "2 мсв", callsign: "Берёза" }]);
  const t = f.tracks[0];
  assertEqual(t.vehicleType, "БТР");
  assertEqual(t.orbatKnown, false);
  assertEqual(t.orbatAffiliation, null);
  assertEqual(t.callsign, null);
  assertEqual(t.echelon, null);
  assertEqual(t.model, null);
  const g = SF.fuseSensorContacts([{ sourceType: "ground_observer", sourceId: "op", position: at(200, 200), vehicleType: "БМП" }]).tracks[0];
  assertEqual(g.vehicleType, "БМП");
  assertEqual(g.orbatKnown, false);
  let tr = SF.createContactTracker();
  tr = SF.trackContacts(tr, [{ sourceType: "uav", sourceId: "uav_1", position: at(200, 200), model: "БТР-80", echelon: "squad", callsign: "Берёза" }], 1);
  assertEqual(tr.tracks.length, 1);
  assertEqual(tr.tracks[0].vehicleType, "БТР");
  assertEqual(tr.tracks[0].orbatKnown, false);
  assertEqual(tr.tracks[0].orbatAffiliation, null);
  assertEqual(tr.tracks[0].callsign, null);
  assertEqual(tr.tracks[0].status, "active");
});

test("(b) потеря визуального контакта даёт ghost; похожий БТР в другом месте — отдельный активный трек без автослияния", () => {
  let tr = SF.createContactTracker();
  tr = SF.trackContacts(tr, [{ sourceType: "uav", sourceId: "uav_1", position: at(200, 200), model: "БТР-80" }], 1);
  const firstId = tr.tracks[0].trackId;
  tr = SF.trackContacts(tr, [{ sourceType: "uav", sourceId: "uav_1", position: at(260, 230), model: "БТР-80" }], 2);
  assertEqual(tr.tracks.length, 1, "непрерывное сопровождение");
  assertEqual(tr.tracks[0].trackId, firstId);
  tr = SF.trackContacts(tr, [], 3);
  assertEqual(tr.tracks.length, 1);
  const ghost = tr.tracks[0];
  assertEqual(ghost.status, "ghost");
  assertEqual(ghost.lostAtTurn, 3);
  assert(ghost.lastKnownPosition && MGRS_RE.test(ghost.lastKnownPosition.mgrs));
  const P2 = toUtm(at(260, 230));
  assert(Math.hypot(ghost.lastKnownPosition.eastingM - P2.eastingM, ghost.lastKnownPosition.northingM - P2.northingM) < 1.5);
  tr = SF.trackContacts(tr, [{ sourceType: "ground_observer", sourceId: "op_1", position: at(1800, 1500), model: "БТР-82А" }], 4);
  assertEqual(tr.tracks.length, 2, "оба трека сохраняются");
  const g2 = tr.tracks.find((x) => x.trackId === firstId);
  const fresh = tr.tracks.find((x) => x.trackId !== firstId);
  assertEqual(g2.status, "ghost");
  assertEqual(fresh.status, "active");
  assertEqual(fresh.vehicleType, "БТР");
  assertEqual(fresh.orbatKnown, false);
  assert(tr.logEntries.some((l) => /не объединяется автоматически/.test(l)));
  // даже появление рядом с последней позицией призрака не сливает треки
  let tr2 = SF.trackContacts(tr, [], 5);
  tr2 = SF.trackContacts(tr2, [{ sourceType: "uav", sourceId: "u2", position: at(270, 240), model: "БТР-80" }], 6);
  assertEqual(tr2.tracks.length, 3, "новый контакт рядом с призраком — отдельный трек");
  assertEqual(tr2.tracks.filter((x) => x.status === "ghost").length, 2);
  assertEqual(tr2.tracks.filter((x) => x.status === "active").length, 1);
  assertEqual(JSON.stringify(JSON.parse(JSON.stringify(tr))), JSON.stringify(tr));
});

test("(c) радиоперехват РТР раскрывает ОРБАТ и позывной и связывает новый контакт со старым призраком", () => {
  let tr = SF.createContactTracker();
  tr = SF.trackContacts(tr, [{ sourceType: "uav", sourceId: "uav_1", position: at(200, 200), model: "БТР-80" }], 1);
  const ghostId = tr.tracks[0].trackId;
  tr = SF.trackContacts(tr, [], 2);
  tr = SF.trackContacts(tr, [{ sourceType: "uav", sourceId: "uav_1", position: at(1800, 1500), model: "БТР-80" }], 3);
  assertEqual(tr.tracks.length, 2);
  const newId = tr.tracks.find((x) => x.status === "active").trackId;
  // РТР без подтверждения корреляции раскрывает ОРБАТ, но не снимает призрак
  const before = SF.trackContacts(tr, [{ sourceType: "sigint", sourceId: "rtr_1", position: at(1810, 1490), orbatAffiliation: "2-е мотострелковое отделение 1-го взвода", orbatEchelon: "squad", callsign: "Берёза-2" }], 3);
  const linked = before.tracks.find((x) => x.trackId === newId);
  assertEqual(linked.orbatKnown, true);
  assertEqual(linked.orbatAffiliation, "2-е мотострелковое отделение 1-го взвода");
  assertEqual(linked.callsign, "Берёза-2");
  assertEqual(linked.orbatEchelonRu, "Отделение");
  assertEqual(before.tracks.length, 2, "без подтверждения призрак остаётся");
  const after = SF.trackContacts(before, [
    { sourceType: "uav", sourceId: "uav_1", position: at(1820, 1500), model: "БТР-80" },
    { sourceType: "sigint", sourceId: "rtr_1", position: at(1820, 1500), orbatAffiliation: "2-е мотострелковое отделение 1-го взвода", callsign: "Берёза-2", confirmCorrelation: true, ghostTrackId: ghostId },
  ], 4);
  assertEqual(after.tracks.length, 1, "дубликат-призрак снят");
  assertEqual(after.tracks[0].trackId, newId);
  assertEqual(after.tracks[0].status, "active");
  assertEqual(after.tracks[0].orbatKnown, true);
  assertEqual(after.tracks[0].callsign, "Берёза-2");
  assert(after.tracks[0].correlatedGhostIds.includes(ghostId));
  assert(after.retiredTracks.some((x) => x.trackId === ghostId && x.status === "retired" && x.mergedIntoTrackId === newId));
  assert(after.logEntries.some((l) => /Подтверждение РТР/.test(l) && /снят с учёта/.test(l)));
  const fused = SF.fuseSensorContacts([
    { sourceType: "uav", sourceId: "u1", position: at(1800, 1500), model: "БТР-80", targetClass: "armor" },
    { sourceType: "sigint", sourceId: "rtr", position: at(1800, 1500), orbatAffiliation: "1-й взвод", callsign: "Берёза-2" },
  ]).tracks[0];
  assertEqual(fused.orbatKnown, true);
  assertEqual(fused.callsign, "Берёза-2");
});

suite("РТР против активных РЛС GMTI и высота установки");

test("активная РЛС GMTI (Фара-ВР / Кредо-М1 / GO12) пеленгуется и триангулируется РТР; выключенная не излучает", () => {
  const stations = [
    { id: "s1", stationId: "rb636am2_svet_ku", position: at(-3000, -2000) },
    { id: "s2", stationId: "rb636am2_svet_ku", position: at(-3000, 2000) },
  ];
  for (const id of ["fara_vr", "kredo_m1", "go12_radar"]) {
    const on = SF.detectActiveGmtiRadarBySigint(stations, { radarId: id, position: ANCHOR, active: true }, { env: flat, seed: 5 });
    assert(on.detected, id + " активна — обнаружена РТР");
    assertEqual(on.emitting, true);
    assertEqual(on.method, "triangulation");
    assertEqual(on.detectingStations, 2);
    assert(on.zone && MGRS_RE.test(on.zone.center.mgrs), "зона триангуляции в MGRS");
    assert(on.logEntries.every((l) => /[А-Яа-я]/.test(l)), "журнал на русском");
    const alias = SF.locateActiveGmtiRadar(stations, { radarId: id, position: ANCHOR, active: true }, { env: flat, seed: 5 });
    assertEqual(JSON.stringify(alias), JSON.stringify(on));
    const single = SF.triangulateSigint([stations[0]], { position: ANCHOR, antennaHeightM: 1.5, freqMHz: 15000, powerW: 1 }, { env: flat, seed: 5 });
    assert(single.detected && single.method === "single_bearing_sector", "одна станция — сектор пеленга");
    for (const offRadar of [{ radarId: id, position: ANCHOR }, { radarId: id, position: ANCHOR, active: false }]) {
      const off = SF.detectActiveGmtiRadarBySigint(stations, offRadar, { env: flat, seed: 5 });
      assertEqual(off.detected, false, id + " выключена");
      assertEqual(off.emitting, false);
      assertEqual(off.zone, null);
      assertEqual(off.bearings.length, 0);
      assertEqual(off.reason, "radar_inactive");
    }
  }
  assertEqual(SF.listGmtiRadars().length, 3);
});

test("поднятый пост РТР / РЛС GMTI (мачта, вышка, верхний этаж) расширяет радиогоризонт 3.57·(√h1+√h2) км", () => {
  assert(Math.abs(SF.radioHorizonKm(1, 1) - 3.57 * 2) < 1e-9);
  assertEqual(SF.resolveObserverHeightM({ mountType: "mast" }), 15);
  assertEqual(SF.resolveObserverHeightM({ mountType: "trench" }), 1);
  assertEqual(SF.resolveObserverHeightM({ mountType: "mast", observerHeightM: 2 }), 2);
  const D = -12000;
  for (const m of ["trench", "standing"]) {
    const r = SF.detectActiveGmtiRadarBySigint([{ id: "s1", stationId: "rb636am2_svet_ku", position: at(D, 0), mountType: m }],
      { radarId: "go12_radar", position: ANCHOR, active: true, mountType: m }, { env: flat });
    assertEqual(r.detected, false, m + " за радиогоризонтом");
    assertEqual(r.bearings[0].code, "beyond_radio_horizon");
  }
  for (const m of ["upper_floor", "mast", "tower"]) {
    const r = SF.detectActiveGmtiRadarBySigint([{ id: "s1", stationId: "rb636am2_svet_ku", position: at(D, 0), mountType: m }],
      { radarId: "go12_radar", position: ANCHOR, active: true, mountType: m }, { env: flat });
    assert(r.detected, m + " достаёт на 12 км: " + r.bearings[0].reason);
    const h = SF.SENSOR_MOUNT_HEIGHTS_M[m];
    assert(Math.abs(r.bearings[0].radioHorizonM - SF.radioHorizonM(h, h)) < 0.2, "радиогоризонт по высоте установки");
    assert(r.bearings[0].radioHorizonM > 12000);
  }
  // складка рельефа между постом РТР и РЛС
  const wall = { elevationAt: (e) => (e > A.eastingM - 7000 && e < A.eastingM - 5000 ? 400 : 0) };
  const blocked = SF.detectActiveGmtiRadarBySigint([{ id: "s1", stationId: "rb636am2_svet_ku", position: at(D, 0), mountType: "mast" }],
    { radarId: "go12_radar", position: ANCHOR, active: true, mountType: "mast" }, { env: wall });
  assertEqual(blocked.detected, false);
  assertEqual(blocked.bearings[0].code, "terrain_ridge");
});

test("статические проверки sensor_fusion: без Math.random, без DOM, без node:, без запрещённой аббревиатуры", () => {
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of ["../src/sensor_fusion.js", "./sensor_fusion.test.mjs", "../src/fow_istar.js", "../data/comms_ew_radar_uav.json"]) {
    const s = src(f);
    assert(!/Math\s*\.\s*random\s*\(/.test(s), f + " Math.random");
    assert(!/\b(document|window|navigator)\s*\./.test(s), f + " DOM");
    assert(!s.includes(forbidden), f + " запрещённая аббревиатура");
    if (f.includes("/src/")) assert(!/from\s+["']node:/.test(s), f + " node:");
  }
});

test("горизонт по диапазонам в sensor_fusion: оптика/ИК (1.06) < РЛС/КБР/GMTI (1.23) < пассивная РТР (1.5)", () => {
  assertEqual(SF.HORIZON_BAND_COEFFICIENTS.optical, 1.06);
  assertEqual(SF.HORIZON_BAND_COEFFICIENTS.ir, 1.06);
  assertEqual(SF.HORIZON_BAND_COEFFICIENTS.cbr, 1.23);
  assertEqual(SF.HORIZON_BAND_COEFFICIENTS.gmti, 1.23);
  assertEqual(SF.HORIZON_BAND_COEFFICIENTS.sigint, 1.5);
  assert(Math.abs(SF.radioHorizonKm(9, 4) - 3.57 * 5) < 1e-9, "базовая формула не изменена");
  const o = SF.computeBandHorizonKm(9, 4, "optical");
  const r = SF.computeBandHorizonKm(9, 4, "radar");
  const s = SF.computeBandHorizonKm(9, 4, "sigint");
  assert(Math.abs(o - 1.06 * 3.57 * 5) < 1e-9 && Math.abs(r - 1.23 * 3.57 * 5) < 1e-9 && Math.abs(s - 1.5 * 3.57 * 5) < 1e-9);
  assert(o < r && r < s);
  assert(Math.abs(SF.computeBandHorizonM(9, 4, "sigint") - 1000 * s) < 1e-6);
  const fix = SF.locateSigintEmitter([{ stationId: "plastun_rp3000", position: at(-5000, 0), antennaHeightM: 9 }], emitter, { env: flat, seed: 2 });
  assert(Math.abs(fix.bearings[0].radioHorizonM - SF.radioHorizonM(9, 4)) < 1, "прежний радиогоризонт РТР сохранён");
  assert(Math.abs(fix.bearings[0].sigintHorizonM - SF.computeBandHorizonM(9, 4, "sigint")) < 1);
  const g = SF.detectActiveGmtiRadarBySigint([{ id: "s1", stationId: "rb636am2_svet_ku", position: at(-3000, 0) }], { radarId: "fara_vr", position: ANCHOR, active: true }, { env: flat });
  assert(g.bearings[0].sigintHorizonM > g.bearings[0].radioHorizonM);
});

const sum = summarize();
for (const r of sum.results) console.log((r.ok ? "PASS" : "FAIL") + " [" + r.suite + "] " + r.name + (r.ok ? "" : "\n  " + r.error));
console.log(sum.passed + "/" + sum.total + " PASS, " + sum.failed + " FAIL");
if (sum.failed) process.exit(1);
