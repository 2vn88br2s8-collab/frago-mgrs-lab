// Автономные тесты src/environment_weather.js (Блок 7: физика среды, местности и погоды).
import { readFileSync } from "node:fs";
import * as E from "../src/environment_weather.js";
import * as T from "../src/terrain_dem.js";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";

const roundTrip = (o) => JSON.parse(JSON.stringify(o));

suite("Блок 7.1: единая матрица типов местности");

test("все 11 типов местности с русскими подписями и тремя группами параметров", () => {
  const ids = ["open_field", "forest", "urban_light", "urban_dense", "marsh_wetland", "road_paved", "dirt_road", "water", "ravine", "industrial", "trench_field"];
  assertEqual(Object.keys(E.LAND_COVER_MATRIX).length, 11);
  for (const id of ids) {
    const p = E.getLandCoverProfile(id);
    assertEqual(p.id, id);
    assertEqual(p.resolvedBy, "exact");
    assert(typeof p.labelRu === "string" && /[А-Яа-яЁё]/.test(p.labelRu), id + ": labelRu");
    for (const m of ["tracked", "wheeled", "foot"]) {
      const v = p.mobilityMult[m];
      assert(typeof v === "number" && v >= 0 && v <= 1.3, id + ": mobility " + m);
    }
    for (const k of ["coverFactor", "concealmentOptics", "concealmentThermal", "concealmentRadar"]) {
      assert(p[k] >= 0 && p[k] <= 1, id + ": " + k);
    }
    assert(typeof p.obstacleHeightM === "number" && p.obstacleHeightM >= 0, id + ": obstacleHeightM");
  }
});

test("согласованность 3-в-1: дороги, болото, вода, лес, поле и плотная застройка", () => {
  const M = E.LAND_COVER_MATRIX;
  assert(M.road_paved.mobilityMult.wheeled > M.open_field.mobilityMult.wheeled, "асфальт быстрее поля для колёсных");
  assert(M.road_paved.mobilityMult.wheeled > M.dirt_road.mobilityMult.wheeled, "асфальт быстрее грунтовки");
  assert(M.marsh_wetland.mobilityMult.wheeled < 0.15, "болото крайне тяжело для колёсных");
  assert(M.marsh_wetland.mobilityMult.wheeled < M.marsh_wetland.mobilityMult.tracked, "гусеницы лучше колёс в болоте");
  assertEqual(M.water.mobilityMult.tracked, 0);
  assertEqual(M.water.mobilityMult.wheeled, 0);
  assert(M.forest.mobilityMult.tracked < M.forest.mobilityMult.foot, "лес замедляет технику сильнее пехоты");
  assert(M.forest.mobilityMult.wheeled < M.forest.mobilityMult.tracked, "колёсным в лесу хуже");
  assert(M.open_field.coverFactor <= 0.1, "поле почти без укрытия");
  assert(M.urban_dense.coverFactor >= 0.7 && M.trench_field.coverFactor >= 0.7, "застройка и окопы дают высокое укрытие");
  assert(M.forest.concealmentOptics > 0.7 && M.forest.concealmentOptics > M.forest.concealmentThermal, "лес скрывает оптически сильнее, чем в ИК");
  assert(M.urban_dense.concealmentOptics > 0.6 && M.urban_dense.concealmentThermal > 0.6 && M.urban_dense.concealmentRadar > 0.6, "плотная застройка скрывает во всех диапазонах");
  for (const k of ["concealmentOptics", "concealmentThermal", "concealmentRadar"]) assert(M.open_field[k] < 0.1, "поле открыто: " + k);
  assert(M.forest.obstacleHeightM >= 15 && M.forest.obstacleHeightM <= 20, "лес 15–20 м");
  assertNear(M.urban_light.obstacleHeightM, 10, 2, "малоэтажка ~10 м");
  assert(M.urban_dense.obstacleHeightM >= 25 && M.urban_dense.obstacleHeightM <= 30, "многоэтажка 25–30 м");
  assertNear(M.industrial.obstacleHeightM, 12, 2, "ангар/промзона ~12 м");
});

test("псевдонимы типов местности и безопасный fallback", () => {
  assertEqual(E.getLandCoverProfile("asphalt").id, "road_paved");
  assertEqual(E.getLandCoverProfile("asphalt").resolvedBy, "alias");
  assertEqual(E.getLandCoverProfile("building").id, "urban_light");
  assertEqual(E.getLandCoverProfile("swamp").id, "marsh_wetland");
  assertEqual(E.getLandCoverProfile("River").id, "water");
  assertEqual(E.getLandCoverProfile("dirt road").id, "dirt_road");
  const fb = E.getLandCoverProfile("неизвестно");
  assertEqual(fb.id, "open_field");
  assertEqual(fb.resolvedBy, "fallback");
  const copy = E.getLandCoverProfile("forest");
  copy.mobilityMult.tracked = 99;
  assert(E.LAND_COVER_MATRIX.forest.mobilityMult.tracked < 1, "профиль — копия");
});

suite("Блок 7.2: рельеф + препятствие = линия горизонта");

test("лес 18 м на ровной местности закрывает пехоту за лесом", () => {
  const env = {
    elevationAt: () => 100,
    landCoverAt: (x) => (x >= 400 && x <= 600 ? "forest" : "open_field"),
  };
  assertNear(E.computeSkylineElevationM(500, 0, env), 118, 1e-9, "линия горизонта в лесу");
  assertNear(E.computeSkylineElevationM(100, 0, env), 100.5, 1e-9, "линия горизонта в поле");
  const obs = { x: 0, y: 0, eyeHeightM: 1.7 };
  const tgt = { x: 1000, y: 0, heightM: 1.7 };
  const r = E.evaluateSkylineLos(obs, tgt, env);
  assertEqual(r.visible, false);
  assertEqual(r.blocked, true);
  assert(r.blockingPoint && r.blockingPoint.x >= 400 && r.blockingPoint.x <= 600, "точка блокировки в лесу");
  assert(r.clearanceM < 0 && r.maxObstructionM > 10, "просвет отрицательный");
  assert(r.logEntries.length > 0 && /перекрыта/.test(r.logEntries[0]), "русский лог");
  const rev = E.evaluateSkylineLos(tgt, obs, env);
  assertEqual(rev.visible, false, "обратная видимость тоже закрыта");
  const open = E.evaluateSkylineLos(obs, tgt, { elevationAt: () => 100, landCoverAt: () => "open_field" });
  assertEqual(open.visible, true, "без леса на ровном поле видно");
});

test("здание и наблюдатель, поднятый выше линии горизонта", () => {
  for (const h of [10, 28]) {
    const env = { elevationAt: () => 50, obstacleHeightAt: (x) => (x >= 450 && x <= 520 ? h : 0) };
    const r = E.evaluateSkylineLos({ x: 0, y: 0 }, { x: 1000, y: 0 }, env);
    assertEqual(r.blocked, true, "здание " + h + " м закрывает");
  }
  const env = { elevationAt: () => 50, obstacleHeightAt: (x) => (x >= 450 && x <= 520 ? 18 : 0) };
  const high = E.evaluateSkylineLos({ x: 0, y: 0, eyeHeightM: 60 }, { x: 1000, y: 0, heightM: 2 }, env);
  assertEqual(high.visible, true, "с высоты 60 м видно поверх леса");
  assert(high.clearanceM > 0);
});

test("препятствия окружения terrain_dem AO Гостомеля учитываются", () => {
  const env = T.createLocalDatasetTerrainEnv("hostomel");
  const f = env.forests.find((z) => z.id === "moshchun_forest");
  const c = f.polygon.reduce((s, p) => ({ e: s.e + p.eastingM / f.polygon.length, n: s.n + p.northingM / f.polygon.length }), { e: 0, n: 0 });
  assertNear(T.obstacleHeightAt(c.e, c.n, env), 18, 1e-9);
  assertNear(E.computeSkylineElevationM(c.e, c.n, { terrainEnv: env }), env.elevationAt(c.e, c.n) + 18, 1e-6);
  // луч запад-восток через лес
  const r = E.evaluateSkylineLos({ x: c.e - 1500, y: c.n, eyeHeightM: 2 }, { x: c.e + 1500, y: c.n, heightM: 2 }, { terrainEnv: env, sampleStepM: 10 });
  assertEqual(typeof r.visible, "boolean");
  assert(r.skylineSamples.length > 10);
  assert(r.skylineSamples.some((s) => s.obstacleHeightM >= 12), "лес попал в выборку линии горизонта");
});

suite("Блок 7.3: уклон, тип ходовой и маршрутизация по стоимости");

test("предельные уклоны различаются для tracked / wheeled / foot", () => {
  const w = E.computeSlopeMobility(0, "wheeled", "open_field");
  assertEqual(w.passable, true);
  assert(E.computeSlopeMobility(23, "wheeled").passable === false && E.computeSlopeMobility(23, "wheeled").speedMult === 0, "колёсные > ~22°");
  assert(E.computeSlopeMobility(23, "tracked").passable === true, "гусеницы на 23° проходят");
  assert(E.computeSlopeMobility(34, "tracked").passable === false, "гусеницы > ~32–35°");
  assert(E.computeSlopeMobility(34, "foot").passable === true, "пехота на 34° проходит");
  assert(E.computeSlopeMobility(46, "foot").passable === false, "пехота > ~45°");
  const s5w = E.computeSlopeMobility(8, "wheeled").speedMult;
  const s5t = E.computeSlopeMobility(8, "tracked").speedMult;
  assert(s5w < s5t, "колёсные теряют скорость на уклоне быстрее гусениц");
  assert(E.computeSlopeMobility(15, "tracked").speedMult < E.computeSlopeMobility(5, "tracked").speedMult, "круче — медленнее");
  assertEqual(E.computeSlopeMobility(0, "tracked", "water").passable, false, "вода без переправы");
  assert(E.computeSlopeMobility(0, "wheeled", "marsh").speedMult < E.computeSlopeMobility(0, "tracked", "marsh").speedMult, "болото");
  assertEqual(T.computeSlopeMobility(10, "foot").mobilityType, "foot", "terrain_dem экспортирует computeSlopeMobility");
});

test("маршрут по стоимости обходит болото и крутой склон", () => {
  const marsh = T.findCostOptimalRoute({ x: 0, y: 0 }, { x: 1000, y: 0 }, {
    mobilityType: "wheeled", cellSizeM: 25, marginM: 400,
    elevationAt: () => 0,
    surfaceAt: (x, y) => (x > 400 && x < 600 && y < 250 ? "marsh_wetland" : "open_field"),
  });
  assertEqual(marsh.found, true);
  assertEqual(marsh.detoured, true, "объезд болота");
  assert(marsh.costSec < marsh.straightCostSec, "объезд быстрее прямой через болото");
  assert(marsh.path.some((p) => p.y >= 240), "путь уходит в сторону от болота");
  assert(!marsh.path.some((p) => p.x > 410 && p.x < 590 && p.y < 240), "путь не идёт через болото");

  // крутой гребень поперёк прямой: склоны ~30°, гребень тянется только до |y| = 300
  const slopeHill = (x, y) => {
    if (Math.abs(y) > 300) return 0;
    const dx = Math.abs(x - 500);
    if (dx > 120) return 0;
    return (120 - dx) * Math.tan(30 * Math.PI / 180);
  };
  const st = T.findCostOptimalRoute({ x: 0, y: 0 }, { x: 1000, y: 0 }, {
    mobilityType: "wheeled", cellSizeM: 25, marginM: 450, elevationAt: slopeHill, surfaceAt: () => "open_field",
  });
  assertEqual(st.found, true);
  assertEqual(st.detoured, true, "объезд крутого склона");
  assert(st.straightBlocked || st.costSec < st.straightCostSec, "прямая через склон дороже или непроходима");
  assert(st.path.some((p) => Math.abs(p.y) >= 300), "путь обходит склон стороной");
  const flat = T.findCostOptimalRoute({ x: 0, y: 0 }, { x: 1000, y: 0 }, { mobilityType: "wheeled", cellSizeM: 25, elevationAt: () => 0 });
  assertEqual(flat.detoured, false, "на ровной однородной местности путь прямой");
  assertNear(flat.lengthM, 1000, 1, "длина прямого пути");
  assert(typeof E.findCostOptimalRoute === "function", "реэкспорт из environment_weather");
});

suite("Блок 7.4: местность × боевая часть");

test("FAE и зажигательные сильнее в лесу и застройке, HE гасится бетоном", () => {
  const faeOpen = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", warheadType: "FAE" });
  const faeForest = E.evaluateTerrainWarheadInteraction({ landCover: "forest", warheadType: "FAE" });
  const faeUrban = E.evaluateTerrainWarheadInteraction({ landCover: "urban_dense", warheadType: "FAE" });
  assert(faeForest.damageMult > faeOpen.damageMult && faeForest.fireRiskMult > faeOpen.fireRiskMult, "FAE в лесу");
  assert(faeUrban.damageMult > faeOpen.damageMult && faeUrban.fireRiskMult > faeOpen.fireRiskMult, "FAE в застройке");
  const incForest = E.evaluateTerrainWarheadInteraction({ landCover: "forest", warheadType: "incendiary" });
  const incUrban = E.evaluateTerrainWarheadInteraction({ landCover: "urban_light", warheadType: "incendiary" });
  const incOpen = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", warheadType: "incendiary" });
  assert(incForest.fireRiskMult > incOpen.fireRiskMult && incUrban.fireRiskMult > incOpen.fireRiskMult, "зажигательная");
  const heOpen = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", warheadType: "HE" });
  const heUrban = E.evaluateTerrainWarheadInteraction({ landCover: "urban_dense", warheadType: "HE" });
  const heInd = E.evaluateTerrainWarheadInteraction({ landCover: "industrial", warheadType: "HE" });
  assert(heUrban.damageMult < heOpen.damageMult && heInd.damageMult < heOpen.damageMult, "HE гасится бетоном");
  for (const r of [faeForest, heUrban, incUrban]) {
    assert(typeof r.reasonRu === "string" && /[А-Яа-я]/.test(r.reasonRu), "reasonRu");
    assert(Array.isArray(r.logEntries) && r.logEntries.length > 0);
    for (const k of ["damageMult", "fireRiskMult", "suppressionMult", "coverEffectiveness"]) assert(typeof r[k] === "number", k);
  }
});

test("воздушный подрыв силён в поле и открытых окопах, слаб под перекрытиями и в зданиях", () => {
  const field = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", warheadType: "HE", fuzeType: "airburst" });
  const trench = E.evaluateTerrainWarheadInteraction({ landCover: "trench_field", warheadType: "HE", fuzeType: "airburst" });
  const urban = E.evaluateTerrainWarheadInteraction({ landCover: "urban_dense", warheadType: "HE", fuzeType: "airburst" });
  const overhead = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", coverType: "overhead_cover", warheadType: "HE", fuzeType: "airburst" });
  const contactField = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", warheadType: "HE", fuzeType: "contact" });
  assert(field.damageMult > contactField.damageMult, "воздушный подрыв в поле сильнее контактного");
  assert(trench.damageMult > contactField.damageMult, "воздушный подрыв над открытым окопом");
  assert(urban.damageMult < field.damageMult * 0.6, "в зданиях воздушный подрыв слаб");
  assert(overhead.damageMult < field.damageMult * 0.6, "под перекрытием слаб");
  const delayed = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", coverType: "overhead_cover", warheadType: "HE", fuzeType: "delayed" });
  const contactOh = E.evaluateTerrainWarheadInteraction({ landCover: "open_field", coverType: "overhead_cover", warheadType: "HE", fuzeType: "contact" });
  assert(delayed.damageMult > contactOh.damageMult, "замедленный пробивает перекрытие");
  for (const w of ["HEAT", "AP", "cluster", "superfrag"]) {
    const r = E.evaluateTerrainWarheadInteraction({ landCover: "forest", warheadType: w });
    assertEqual(r.warheadType, w);
  }
});

suite("Блок 7.5: облачность, туман и высота БпЛА");

test("ровно 11 профилей облачности и тумана", () => {
  const ids = ["clear", "few_clouds", "scattered", "broken_high", "overcast_high", "overcast_mid", "low_stratus", "very_low_ceiling", "light_fog", "moderate_fog", "dense_ground_fog"];
  assertEqual(E.CLOUD_FOG_PROFILES.length, 11);
  ids.forEach((id, i) => {
    const p = E.CLOUD_FOG_PROFILES[i];
    assertEqual(p.id, id);
    assertEqual(p.level, i);
    assert(/[А-Яа-я]/.test(p.labelRu), id);
    for (const k of ["ceilingM", "density", "visibilityM", "opticsAttenuation", "thermalAttenuation", "radarAttenuation"]) assert(typeof p[k] === "number", id + k);
    assert(p.density >= 0 && p.density <= 1);
  });
  for (const p of E.CLOUD_FOG_PROFILES.slice(6)) assert(p.ceilingM >= 0 && p.ceilingM <= 600, p.id + " низкая кромка");
  assert(E.CLOUD_FOG_PROFILES[10].visibilityM < E.CLOUD_FOG_PROFILES[0].visibilityM);
  assert(E.CLOUD_FOG_PROFILES[10].opticsAttenuation > E.CLOUD_FOG_PROFILES[10].thermalAttenuation, "туман сильнее бьёт по оптике");
  assert(E.CLOUD_FOG_PROFILES[10].thermalAttenuation > E.CLOUD_FOG_PROFILES[10].radarAttenuation, "РЛС устойчивее");
  const a = E.evaluateCloudFogAttenuation("clear", { distanceM: 2000 });
  const b = E.evaluateCloudFogAttenuation("dense_ground_fog", { distanceM: 2000 });
  assertNear(a.transmittance, 1, 1e-9);
  assert(b.transmittance < 0.3, "плотный туман");
  assert(b.radarTransmittance > b.opticsTransmittance);
  assertEqual(E.getCloudFogProfile(7).id, "very_low_ceiling");
});

test("компромисс высоты БпЛА: выше кромки теряет оптику, ниже — видит, но рискует", () => {
  const above = E.evaluateUavAltitudeTradeoff({ uavAltitudeM: 500, cloudProfileId: "low_stratus", hasSmallArmsThreat: true, hasShradThreat: true });
  const below = E.evaluateUavAltitudeTradeoff({ uavAltitudeM: 200, cloudProfileId: "low_stratus", hasSmallArmsThreat: true, hasShradThreat: true });
  assertEqual(above.aboveCeiling, true);
  assertEqual(below.aboveCeiling, false);
  assert(above.opticsQuality < 0.5, "выше кромки оптика потеряна: " + above.opticsQuality);
  assert(below.opticsQuality > above.opticsQuality + 0.3, "ниже кромки оптика восстановлена");
  assert(below.thermalQuality > above.thermalQuality, "ИК");
  assert(below.detectionRisk > above.detectionRisk, "ниже кромки риск обнаружения выше");
  assert(below.aaThreatRisk > above.aaThreatRisk, "ниже кромки риск ПВО выше");
  assert(/[А-Яа-я]/.test(below.logEntries[0]));
  const clear = E.evaluateUavAltitudeTradeoff({ uavAltitudeM: 500, cloudProfileId: "clear" });
  assert(clear.opticsQuality > 0.9, "в ясную погоду оптика работает");
});

suite("Блок 7.6: осадки");

test("7 профилей осадков, деградация FAE и грунта", () => {
  const ids = ["none", "drizzle", "rain", "heavy_rain", "storm", "snow", "blizzard"];
  assertEqual(Object.keys(E.PRECIPITATION_PROFILES).length, 7);
  for (const id of ids) {
    const p = E.evaluatePrecipitationEffects(id);
    assertEqual(p.id, id);
    assert(/[А-Яа-я]/.test(p.labelRu));
    for (const k of ["opticsMult", "thermalMult", "hfRadarMult", "faeDegradationMult", "wetSoilPenalty", "dirtRoadSpeedMult"]) assert(typeof p[k] === "number", id + k);
    assert(p.logEntries.length > 0);
  }
  const P = E.PRECIPITATION_PROFILES;
  assertEqual(P.none.faeDegradationMult, 1);
  assert(P.heavy_rain.faeDegradationMult <= 0.65 && P.storm.faeDegradationMult < P.heavy_rain.faeDegradationMult, "FAE в сильный дождь и шторм");
  assert(P.storm.opticsMult < P.rain.opticsMult && P.rain.opticsMult < P.none.opticsMult);
  assert(P.heavy_rain.thermalMult < P.none.thermalMult && P.heavy_rain.hfRadarMult < P.none.hfRadarMult);
  assert(P.blizzard.opticsMult < P.snow.opticsMult);
  assert(P.storm.wetSoilPenalty > P.rain.wetSoilPenalty && P.rain.dirtRoadSpeedMult < 1);
  assert(E.evaluatePrecipitationEffects("storm", { surfaceType: "dirt_road" }).soilSpeedMult < E.evaluatePrecipitationEffects("storm", { surfaceType: "road_paved" }).soilSpeedMult);
});

suite("Блок 7.7: ветер и температура");

test("снос и рассеивание дыма, ограничения малых БпЛА", () => {
  const calm = E.computeSmokeDrift({ originX: 0, originY: 0, windSpeedMs: 1, windDirDeg: 90, elapsedSec: 300, baseRadiusM: 25 });
  const windy = E.computeSmokeDrift({ originX: 0, originY: 0, windSpeedMs: 8, windDirDeg: 90, elapsedSec: 300, baseRadiusM: 25 });
  assert(windy.driftM > calm.driftM * 5, "сильнее ветер — дальше снос");
  assert(windy.centerX > 0 && Math.abs(windy.centerY) < 1e-6, "снос на восток при ветре, дующем на восток");
  assert(windy.density < calm.density, "сильнее ветер — быстрее рассеивание");
  assert(windy.elongation > calm.elongation, "шлейф вытягивается");
  const later = E.computeSmokeDrift({ originX: 0, originY: 0, windSpeedMs: 8, windDirDeg: 90, elapsedSec: 1200, baseRadiusM: 25 });
  assert(later.density < windy.density, "со временем плотность падает");
  const north = E.computeSmokeDrift({ originX: 10, originY: 10, windSpeedMs: 5, windDirDeg: 0, elapsedSec: 60 });
  assert(north.centerY > 10 && Math.abs(north.centerX - 10) < 1e-6, "снос на север");

  const calmU = E.evaluateWindAndTemperature({ windSpeedMs: 2, airTempC: 15 });
  const gusty = E.evaluateWindAndTemperature({ windSpeedMs: 12, gustMs: 15, airTempC: 15 });
  const storm = E.evaluateWindAndTemperature({ windSpeedMs: 17, gustMs: 22, airTempC: 15 });
  assertEqual(calmU.uavCanFly, true);
  assert(gusty.uavBatteryDrainMult > calmU.uavBatteryDrainMult, "расход батареи растёт с ветром");
  assertEqual(gusty.uavRiskLevel, "high");
  assertEqual(storm.uavCanFly, false);
  assertEqual(storm.uavRiskLevel, "grounded");
});

test("температура: тепловой контраст и расход воды пехоты", () => {
  const hotDay = E.evaluateWindAndTemperature({ airTempC: 34, isDay: true });
  const coldNight = E.evaluateWindAndTemperature({ airTempC: -8, isDay: false });
  const mildDay = E.evaluateWindAndTemperature({ airTempC: 15, isDay: true });
  assert(coldNight.thermalContrastMult > hotDay.thermalContrastMult, "холодная ночь контрастнее жаркого дня");
  assert(hotDay.thermalContrastMult < mildDay.thermalContrastMult, "жара снижает контраст");
  assert(hotDay.waterConsumptionMult > mildDay.waterConsumptionMult * 1.3, "в жару расход воды резко выше");
  assert(E.evaluateWindAndTemperature({ airTempC: 40, isDay: true }).waterConsumptionMult > hotDay.waterConsumptionMult);
  assert(hotDay.logEntries.length === 2);
});

suite("Блок 7.8: освещённость, сумерки, ночь и фаза Луны");

test("фазы суток и влияние Луны на глаз, бинокль и ПНВ, но не на тепловизор", () => {
  const day = E.evaluateIllumination({ hourLocal: 12, cloudProfileId: "clear", moonPhase: 0 });
  const civil = E.evaluateIllumination({ hourLocal: 18.3, cloudProfileId: "clear", moonPhase: 0 });
  const naut = E.evaluateIllumination({ hourLocal: 18.9, cloudProfileId: "clear", moonPhase: 0 });
  const night = E.evaluateIllumination({ hourLocal: 1, cloudProfileId: "clear", moonPhase: 0 });
  assertEqual(day.phase, "day");
  assertEqual(civil.phase, "civil_twilight", "гражданские сумерки, высота Солнца " + civil.solarElevationDeg);
  assertEqual(naut.phase, "nautical_twilight", "навигационные сумерки, высота Солнца " + naut.solarElevationDeg);
  assertEqual(night.phase, "night");
  assert(day.illuminationLux > civil.illuminationLux && civil.illuminationLux > naut.illuminationLux && naut.illuminationLux > night.illuminationLux, "освещённость убывает");
  for (const r of [day, civil, naut, night]) assert(/[А-Яа-я]/.test(r.labelRu));
  assert(day.nakedEyeMult > 0.9);

  const newMoon = E.evaluateIllumination({ hourLocal: 1, cloudProfileId: "clear", moonPhase: 0 });
  const fullMoon = E.evaluateIllumination({ hourLocal: 1, cloudProfileId: "clear", moonPhase: 1 });
  assert(fullMoon.illuminationLux > newMoon.illuminationLux * 10, "полнолуние светлее");
  assert(fullMoon.nvgMult > newMoon.nvgMult, "ПНВ лучше при полной Луне");
  assert(fullMoon.nakedEyeMult > newMoon.nakedEyeMult, "глаз");
  assert(fullMoon.binocularsMult > newMoon.binocularsMult, "бинокль");
  assertEqual(fullMoon.thermalMult, newMoon.thermalMult, "тепловизор не зависит от освещённости");
  const overcastNew = E.evaluateIllumination({ hourLocal: 1, cloudProfileId: "overcast_mid", moonPhase: 0 });
  assert(overcastNew.nvgMult <= newMoon.nvgMult, "сплошная облачность в новолуние ухудшает ПНВ");
  const overcastFull = E.evaluateIllumination({ hourLocal: 1, cloudProfileId: "overcast_mid", moonPhase: 1 });
  assertEqual(overcastFull.thermalMult, fullMoon.thermalMult);
  assert(overcastFull.illuminationLux < fullMoon.illuminationLux, "облака гасят лунный свет");
});

suite("Блок 7.9: кривизна Земли и рефракция");

test("коэффициенты 1.06 / 1.23 / 1.5 и порядок горизонтов", () => {
  const C = E.REFRACTION_COEFFICIENTS;
  assertEqual(C.optics, 1.06); assertEqual(C.laser, 1.06);
  assertEqual(C.ir, 1.23); assertEqual(C.thermal, 1.23); assertEqual(C.vhf, 1.23);
  assertEqual(C.radar, 1.5); assertEqual(C.microwave, 1.5);
  const opt = E.computeHorizonDistanceM(2, 2, "optics");
  const ir = E.computeHorizonDistanceM(2, 2, "ir");
  const vhf = E.computeHorizonDistanceM(2, 2, "vhf");
  const radar = E.computeHorizonDistanceM(2, 2, "radar");
  assert(radar > ir && ir > opt && vhf === ir, "РЛС > ИК/УКВ > оптика");
  assertNear(opt, 1.06 * 3570 * (Math.sqrt(2) + Math.sqrt(2)), 1e-6, "формула как в fow_istar: k·3,57·(√h1+√h2) км");
  assertNear(radar / opt, 1.5 / 1.06, 1e-9);
  assertEqual(E.computeHorizonDistanceM(10, 10), E.computeHorizonDistanceM(10, 10, "optics"));
});

test("прогиб кривизны: одиночный и промежуточный по хорде", () => {
  const single = E.computeEarthCurvatureDropM(10000, "optics");
  assert(single.singleEndedDropM > 0);
  assertNear(single.singleEndedDropM, 1e8 / (2 * 6371000 * 1.06 * 1.06), 1e-3);
  const mid = E.computeEarthCurvatureDropM(5000, "optics", { totalDistanceM: 10000, fromStartM: 5000 });
  assert(mid.chordBulgeM > 0 && mid.intermediateDropM > 0, "промежуточный прогиб > 0");
  const end = E.computeEarthCurvatureDropM(0, "optics", { totalDistanceM: 10000, fromStartM: 0 });
  assertEqual(end.chordBulgeM, 0);
  const radar = E.computeEarthCurvatureDropM(10000, "radar");
  assert(radar.singleEndedDropM < single.singleEndedDropM, "сильнее рефракция — меньше прогиб");
  const los = E.evaluateSkylineLos({ x: 0, y: 0, eyeHeightM: 2 }, { x: 20000, y: 0, heightM: 2 }, { elevationAt: () => 0, earthCurvature: true, band: "optics" });
  assertEqual(los.blocked, true, "на 20 км кривизна закрывает низкие цели");
  assert(los.skylineSamples.some((s) => s.curvatureDropM > 0));
});

suite("Блок 7.10: локальные зоны среды");

test("круговые и полигональные зоны перекрывают глобальную погоду только внутри", () => {
  const base = { cloudProfileId: "clear", precipitation: "none", windSpeedMs: 3, airTempC: 12 };
  const fog = E.createEnvironmentZone({ id: "fog1", shape: "circle", centerX: 1000, centerY: 1000, radiusM: 300, preset: "river_fog" });
  const smoke = E.createEnvironmentZone({ id: "smoke1", shape: "polygon", polygon: [{ x: 2000, y: 2000 }, { x: 2400, y: 2000 }, { x: 2400, y: 2300 }, { x: 2000, y: 2300 }], preset: "fire_thermal" });
  const squall = E.createEnvironmentZone({ id: "sq1", centerX: 5000, centerY: 5000, radiusM: 200, preset: "squall" });
  assertEqual(fog.shape, "circle");
  assertEqual(smoke.shape, "polygon");
  assertEqual(squall.shape, "circle");
  const zones = [fog, smoke, squall];

  const inFog = E.resolveEnvironmentAtPoint(1050, 1000, base, zones);
  assertEqual(inFog.cloudProfileId, "moderate_fog");
  assert(inFog.activeZones.includes("fog1"));
  assertEqual(inFog.environment.cloudProfileId, "moderate_fog");

  const inSmoke = E.resolveEnvironmentAtPoint(2200, 2100, base, zones);
  assertEqual(inSmoke.airTempC, 60);
  assert(inSmoke.smokeDensity > 0.5 && inSmoke.thermalNoise > 0.5);
  assert(inSmoke.activeZones.includes("smoke1"));

  const inSq = E.resolveEnvironmentAtPoint(5000, 5000, base, zones);
  assertEqual(inSq.windSpeedMs, 18);
  assertEqual(inSq.precipitation, "storm");

  const outside = E.resolveEnvironmentAtPoint(2300, 1000, base, zones);
  assertEqual(outside.cloudProfileId, "clear");
  assertEqual(outside.windSpeedMs, 3);
  assertEqual(outside.airTempC, 12);
  assertEqual(outside.activeZones.length, 0);
  assertEqual(base.cloudProfileId, "clear", "базовая погода не мутирует");
  assert(/[А-Яа-я]/.test(inFog.logEntries[0]));

  const low = E.createEnvironmentZone({ id: "low", centerX: 0, centerY: 0, radiusM: 100, overrides: { windSpeedMs: 5 }, priority: 1 });
  const high = E.createEnvironmentZone({ id: "high", centerX: 0, centerY: 0, radiusM: 100, overrides: { windSpeedMs: 9 }, priority: 5 });
  const ov = E.resolveEnvironmentAtPoint(0, 0, base, [high, low]);
  assertEqual(ov.windSpeedMs, 9, "больший приоритет перекрывает");
  assertEqual(ov.activeZones.join(","), "low,high");
});

suite("Блок 7: JSON, детерминизм и статические проверки");

test("результаты сериализуются в JSON без потерь и детерминированы", () => {
  const results = [
    E.getLandCoverProfile("forest"),
    E.evaluateSkylineLos({ x: 0, y: 0 }, { x: 1000, y: 0 }, { elevationAt: () => 0, landCoverAt: (x) => (x > 400 && x < 600 ? "forest" : "open_field") }),
    E.computeSlopeMobility(12, "tracked", "forest"),
    E.findCostOptimalRoute({ x: 0, y: 0 }, { x: 300, y: 0 }, { elevationAt: () => 0 }),
    E.evaluateTerrainWarheadInteraction({ landCover: "forest", warheadType: "FAE" }),
    E.evaluateCloudFogAttenuation("moderate_fog", { distanceM: 500, altitudeM: 20 }),
    E.evaluateUavAltitudeTradeoff({ uavAltitudeM: 80, cloudProfileId: "moderate_fog" }),
    E.evaluatePrecipitationEffects("heavy_rain"),
    E.computeSmokeDrift({ windSpeedMs: 4, windDirDeg: 45, elapsedSec: 120 }),
    E.evaluateWindAndTemperature({ windSpeedMs: 6, airTempC: 31 }),
    E.evaluateIllumination({ hourLocal: 22, moonPhase: 0.5 }),
    E.computeEarthCurvatureDropM(3000, "radar", { totalDistanceM: 8000, fromStartM: 3000 }),
    E.createEnvironmentZone({ preset: "artillery_smoke", centerX: 1, centerY: 2, radiusM: 50 }),
    E.resolveEnvironmentAtPoint(1, 2, { cloudProfileId: "clear" }, [E.createEnvironmentZone({ id: "z", preset: "artillery_smoke", centerX: 1, centerY: 2, radiusM: 50 })]),
  ];
  for (const r of results) assertEqual(JSON.stringify(roundTrip(r)), JSON.stringify(r), "JSON round-trip");
  const a = JSON.stringify(E.evaluateSkylineLos({ x: 0, y: 0 }, { x: 800, y: 100 }, { terrainEnv: T.createLocalDatasetTerrainEnv("hostomel") }));
  const b = JSON.stringify(E.evaluateSkylineLos({ x: 0, y: 0 }, { x: 800, y: 100 }, { terrainEnv: T.createLocalDatasetTerrainEnv("hostomel") }));
  assertEqual(a, b, "детерминизм");
  const r1 = E.createEnvironmentRng(42); const r2 = E.createEnvironmentRng(42);
  assertEqual(r1.next(), r2.next(), "поток src/rng.js детерминирован");
});

test("статические проверки: без Math.random, DOM и запрещённой аббревиатуры", () => {
  const files = ["../src/environment_weather.js", "../src/terrain_dem.js", "./environment_weather.test.mjs"];
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\.random\s*\(/.test(src), f + ": Math.random");
    assert(!src.includes(forbidden), f + ": запрещённая аббревиатура");
    assert(!/\b(document|window|navigator)\s*\./.test(src), f + ": DOM");
  }
});

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[environment_weather] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
