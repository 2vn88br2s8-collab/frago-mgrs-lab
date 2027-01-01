// Автономные тесты src/terrain_dem.js (Волна C3: DEM AO Гостомеля, укрытия, бой «боец против бойца»).
import { readFileSync } from "node:fs";
import * as T from "../src/terrain_dem.js";
import { computeLineOfSight, LOCAL_DATASET_AO_REFERENCE_POINTS } from "../src/physical_los.js";
import { findPath } from "../src/mgrs_pathfinding.js";
import { planManeuverRoute } from "../src/maneuver_modes.js";
import { createEngineeringState, startDigging } from "../src/engineering.js";
import { resolveSquadEngagement, resolveSoldierCover as combatResolveCover } from "../src/squad_combat.js";
import { createSoldier } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";

const env = T.createLocalDatasetTerrainEnv("hostomel");
const REF = Object.fromEntries(LOCAL_DATASET_AO_REFERENCE_POINTS.map((p) => [p.id, p]));
const mk = (e, n) => ({ eastingM: e, northingM: n, zone: 36, hemisphere: "N" });
const centroid = (poly) => poly.reduce((s, p) => ({ e: s.e + p.eastingM / poly.length, n: s.n + p.northingM / poly.length }), { e: 0, n: 0 });
const zone = (id) => env.zones.find((z) => z.id === id);

suite("terrain_dem: рельеф DEM AO Гостомеля");

test("опорные точки AO воспроизводятся точно, пойма Ирпеня ниже ВПП, ВПП ниже возвышенностей", () => {
  for (const p of LOCAL_DATASET_AO_REFERENCE_POINTS) assertNear(env.elevationAt(p), p.elevationM, 1e-6, p.id);
  const irpin = env.elevationAt(REF.irpin_bridge_hostomel);
  const host = env.elevationAt(REF.hostomel_center);
  const rwy = env.elevationAt(REF.antonov_airport_ref);
  const ridge = env.elevationAt(297800, 5610500);
  assert(irpin >= 105 && irpin <= 110, "пойма Ирпеня ~105–110 м: " + irpin);
  assert(host >= 105 && host <= 112, "центр Гостомеля в низкой части: " + host);
  assert(rwy >= 152 && rwy <= 160, "ВПП ~158 м: " + rwy);
  assert(irpin < rwy && host < rwy, "пойма ниже ВПП");
  assert(ridge > rwy && ridge >= 165 && ridge <= 182, "возвышенность выше ВПП: " + ridge);
  let maxZ = -Infinity; let minZ = Infinity;
  for (let e = 297000; e <= 311000; e += 200) for (let n = 5601000; n <= 5615000; n += 200) {
    const z = env.elevationAt(e, n);
    maxZ = Math.max(maxZ, z); minZ = Math.min(minZ, z);
  }
  assert(maxZ >= 165 && maxZ <= 182.5, "максимум рельефа в диапазоне возвышенностей: " + maxZ);
  assert(minZ >= 100 && minZ < 110, "минимум — русло/пойма: " + minZ);
});

test("все соглашения вызова elevationAt дают одну высоту", () => {
  const p = REF.irpin_bridge_hostomel;
  const d = describePosition(p.mgrs);
  const vals = [
    env.elevationAt(p.mgrs),
    env.elevationAt({ mgrs: p.mgrs }),
    env.elevationAt({ lat: p.lat, lon: p.lon }),
    env.elevationAt({ easting: p.eastingM, northing: p.northingM, zone: 36 }),
    env.elevationAt({ eastingM: p.eastingM, northingM: p.northingM, zone: 36 }),
    env.elevationAt({ utm: { easting: p.eastingM, northing: p.northingM, zone: 36 } }),
    env.elevationAt(p.eastingM, p.northingM),
    env.elevationAt(321.5, { eastingM: p.eastingM, northingM: p.northingM, zone: 36 }),
    env.elevationAt({ position: p.mgrs }),
    T.elevationAt(p.mgrs),
  ];
  for (const v of vals) assertNear(v, 107, 1e-6, "соглашение вызова");
  assert(d.mgrs.startsWith("36UUB"), "MGRS в квадрате 36UUB");
});

test("рельеф непрерывен: малый шаг — малое изменение высоты, без скачков", () => {
  let maxDelta = 0;
  for (let i = 0; i < 3000; i++) {
    const e = 297500 + ((i * 73) % 12500) + (i % 7) * 0.37;
    const n = 5601500 + ((i * 117) % 12500) + (i % 5) * 0.61;
    const z = env.elevationAt(e, n);
    maxDelta = Math.max(maxDelta, Math.abs(env.elevationAt(e + 1, n) - z), Math.abs(env.elevationAt(e, n + 1) - z));
  }
  assert(maxDelta < 0.5, "изменение за 1 м меньше 0.5 м: " + maxDelta);
});

suite("terrain_dem: slopeAt");

test("ВПП почти горизонтальна, склоны долины Ирпеня и ж/д насыпи круче 5°", () => {
  const a = REF.antonov_rwy15_threshold; const b = REF.antonov_rwy33_threshold;
  for (let t = 0; t <= 1.0001; t += 0.1) {
    const s = env.slopeAt(a.eastingM + (b.eastingM - a.eastingM) * t, a.northingM + (b.northingM - a.northingM) * t);
    assert(s.slopeDeg < 1, "уклон ВПП < 1°: " + s.slopeDeg);
    assertNear(s.gradePercent, Math.tan(s.slopeDeg * Math.PI / 180) * 100, 1e-9, "gradePercent");
  }
  const B = REF.irpin_bridge_hostomel;
  const bankE = env.slopeAt(B.eastingM + 40, B.northingM + 300);
  const bankW = env.slopeAt(B.eastingM, B.northingM + 300);
  assert(bankE.slopeDeg > 5, "восточный склон долины > 5°: " + bankE.slopeDeg);
  assert(bankW.slopeDeg > 5, "западный склон долины > 5°: " + bankW.slopeDeg);
  // экспозиция: восточный берег русла понижается к западу (к руслу) — азимут спуска ~270°
  assert(Math.abs(bankE.aspectDeg - 270) < 25, "экспозиция восточного берега на запад: " + bankE.aspectDeg);
  assert(Math.abs(bankW.aspectDeg - 90) < 25, "экспозиция западного берега на восток: " + bankW.aspectDeg);
  const rail = zone("railway_kyiv_korosten").points;
  const m = { e: (rail[1].eastingM + rail[2].eastingM) / 2, n: (rail[1].northingM + rail[2].northingM) / 2 };
  const rs = env.slopeAt(m.e, m.n + 10);
  assert(rs.slopeDeg > 5, "склон ж/д насыпи > 5°: " + rs.slopeDeg);
  assertNear(rs.gradePercent, Math.hypot(rs.dzDx, rs.dzDy) * 100, 1e-9, "gradePercent насыпи");
  assert(typeof rs.elevationM === "number" && rs.stepM === 5, "высота и шаг в результате");
  assert(T.slopeAt(REF.antonov_airport_ref).slopeDeg < 1, "slopeAt по умолчанию");
});

suite("terrain_dem: интеграция с LOS и маршрутизатором");

test("elevationAt работает в computeLineOfSight: возвышенность перекрывает LOS", () => {
  const obs = mk(296600, 5610500); const tgt = mk(299000, 5610500);
  const terr = env.losTerrain(obs, tgt);
  const ridge = computeLineOfSight({ observer: obs, target: tgt, terrain: terr });
  assertEqual(ridge.hasLOS, false, "LOS через гребень 178 м перекрыта");
  assert(ridge.blockingPoint && ridge.blockingPoint.terrainM > 177, "точка перекрытия на гребне");
  assertNear(ridge.observerGroundM, env.elevationAt(obs), 1e-6, "высота земли наблюдателя из DEM");
  // прямая передача env.elevationAt (сигнатура distanceM, point) — профиль рельефа тот же
  const direct = computeLineOfSight({ observer: obs, target: tgt, terrain: { elevationAt: env.elevationAt },
    observerGroundM: env.elevationAt(obs), targetGroundM: env.elevationAt(tgt) });
  assertEqual(direct.hasLOS, false);
  assertNear(direct.blockingPoint.terrainM, ridge.blockingPoint.terrainM, 1e-9, "тот же профиль");
  // вдоль ВПП рельеф ровный — LOS открыта
  const o2 = REF.antonov_rwy15_threshold; const t2 = REF.antonov_rwy33_threshold;
  const flat = computeLineOfSight({ observer: o2.mgrs, target: t2.mgrs, terrain: env.losTerrain(o2, t2) });
  assertEqual(flat.hasLOS, true, "LOS вдоль ВПП открыта");
  // наблюдатель на краю плато ВПП смотрит вниз в пойму: бровка плато перекрывает стоящую цель
  const o3 = mk(303600, 5607660); const t3 = REF.hostomel_center;
  const rim = computeLineOfSight({ observer: o3, target: t3.mgrs, terrain: env.losTerrain(o3, t3) });
  assertEqual(rim.hasLOS, false, "бровка плато перекрывает LOS в пойму");
  // рельеф учитывается: на плоской модели та же линия открыта
  assertEqual(computeLineOfSight({ observer: o3, target: t3.mgrs, terrain: env.elevationAt(o3) }).hasLOS, true, "без рельефа LOS открыта");
});

test("findPath с DEM: набор высоты от Ирпеня к ВПП, река только по мосту", () => {
  const B = REF.irpin_bridge_hostomel;
  const up = findPath({ start: B.mgrs, goal: REF.antonov_airport_ref.mgrs, profileId: "soldier", elevationAt: env.elevationAt, cellM: 25 });
  assert(up.found, "маршрут найден");
  assert(up.elevationGainM > 40 && up.elevationGainM < 60, "набор высоты ~49 м: " + up.elevationGainM);
  assertNear(up.waypoints[0].elevationM, 107, 1e-6, "высота старта");

  const bounds = { minEasting: B.eastingM - 700, maxEasting: B.eastingM + 700, minNorthing: B.northingM - 300, maxNorthing: B.northingM + 900 };
  const base = { start: mk(B.eastingM - 250, B.northingM + 300), goal: mk(B.eastingM + 300, B.northingM + 300), profileId: "bmp2",
    buildings: env.buildings, rivers: env.rivers, elevationAt: env.elevationAt, bounds, cellM: 20 };
  const viaBridge = findPath({ ...base, crossings: env.crossings });
  assert(viaBridge.found, "через мост маршрут есть");
  assert(viaBridge.usedCrossings.some((c) => c.id === "irpin_bridge_hostomel"), "использован мост: " + JSON.stringify(viaBridge.usedCrossings));
  assert(viaBridge.totalDistanceM > 550, "маршрут идёт к мосту и обратно: " + viaBridge.totalDistanceM);
  const noBridge = findPath({ ...base, crossings: [] });
  assertEqual(noBridge.found, false, "без моста и брода река непроходима");
  // planManeuverRoute принимает env целиком
  const route = planManeuverRoute({ id: "u1", side: "zsu", position: base.start, profileId: "bmp2" }, base.goal, "contact", { ...env, bounds, cellM: 20 });
  assert(route.ok, "planManeuverRoute ok");
  assert(route.points.length >= 2, "точки маршрута");
});

test("findPath: техника пересекает ж/д насыпь только по переезду", () => {
  const C = REF.bucha_station_approach;
  const bounds = { minEasting: C.eastingM - 1400, maxEasting: C.eastingM + 2200, minNorthing: C.northingM - 900, maxNorthing: C.northingM + 900 };
  const req = { start: mk(C.eastingM - 600, C.northingM - 500), goal: mk(C.eastingM - 600, C.northingM + 300), profileId: "bmp2",
    railways: env.railways, levelCrossings: env.levelCrossings, elevationAt: env.elevationAt, bounds, cellM: 15 };
  const veh = findPath(req);
  assert(veh.found, "техника находит путь через переезд");
  assert(veh.usedCrossings.some((c) => c.id === "railway_level_crossing_bucha"), "использован переезд: " + JSON.stringify(veh.usedCrossings));
  assert(!veh.crossedObstacles.some((o) => o.kind === "embankment" || o.kind === "railway"), "насыпь не пересечена вне переезда");
  const inf = findPath({ ...req, profileId: "soldier" });
  assert(inf.found && inf.totalDistanceM < veh.totalDistanceM, "пехота пересекает насыпь напрямую, путь короче");
  const noLc = findPath({ ...req, levelCrossings: [] });
  assertEqual(noLc.found, false, "без переезда техника не пересекает насыпь");
});

suite("terrain_dem: укрытия");

test("coverAt: открытое место, лес, кустарник, здание, вал, воронка, ж/д насыпь", () => {
  const open = env.coverAt(REF.antonov_rwy33_threshold);
  assertEqual(open.coverType, "open");
  assertEqual(open.directFireProtection, 0);
  const forest = env.coverAt(centroid(zone("moshchun_forest").polygon));
  assertEqual(forest.coverType, "forest");
  const brush = env.coverAt(centroid(zone("irpin_floodplain_brush").polygon));
  assertEqual(brush.coverType, "brush");
  for (const id of ["antonov_hangar_1", "gostomel_block_1", "bucha_block_1"]) {
    assertEqual(env.coverAt(centroid(zone(id).polygon)).coverType, "building", id);
  }
  assertEqual(env.coverAt(centroid(zone("airport_berm_east").polygon)).coverType, "berm");
  const crater = env.coverAt(centroid(zone("shell_crater_1").polygon));
  assertEqual(crater.coverType, "berm");
  assertEqual(crater.combatCover, "crater");
  const order = ["open", "brush", "forest", "berm", "building"];
  const prot = { open: open.directFireProtection, brush: brush.directFireProtection, forest: forest.directFireProtection,
    berm: crater.directFireProtection, building: env.coverAt(centroid(zone("antonov_hangar_1").polygon)).directFireProtection };
  for (let i = 1; i < order.length; i++) assert(prot[order[i]] > prot[order[i - 1]], "защита растёт: " + order[i]);
  for (const c of [open, forest, brush, crater]) {
    assert(T.COVER_TYPES.includes(c.coverType), "тип из списка");
    assert(typeof c.label === "string" && typeof c.source === "string", "label/source");
    assert(c.concealment >= 0 && c.concealment <= 1 && c.fragProtection >= 0 && c.fragProtection <= 1, "диапазоны");
  }
  assert(env.coverAreas.length >= 3 && env.coverZones === env.coverAreas, "coverZones для preferCover");
});

test("инженерные окопы и перекрытые щели из src/engineering.js дают лучшую защиту", () => {
  const pos = offsetMeters(REF.antonov_airport_ref.mgrs, 0, -1200).mgrs;
  assertEqual(T.coverAt(pos, env).coverType, "open");
  const st = createEngineeringState({ seed: 3 });
  startDigging(st, { position: pos, radiusM: 30 });
  const f = st.fortifications[0];
  f.progress = 30; f.stage = "hasty";
  assertEqual(T.coverAt(pos, env, st).coverType, "berm", "ячейка лёжа");
  f.progress = 70; f.stage = "standing_trench";
  const trench = T.coverAt(pos, env, st);
  assertEqual(trench.coverType, "trench");
  assertEqual(trench.source, "engineering");
  f.progress = 100; f.stage = "overhead_cover";
  const oh = T.coverAt(pos, env, st);
  assertEqual(oh.coverType, "overhead_cover");
  assert(oh.fragProtection > trench.fragProtection, "перекрытая щель лучше защищает от осколков");
  // вне радиуса фортификации — снова местность
  assertEqual(T.coverAt(offsetMeters(pos, 200, 0).mgrs, env, st).coverType, "open");
  // в здании окоп не нужен, но перекрытая щель лучше здания? здание рангом ниже окопа
  const hangar = centroid(zone("antonov_hangar_1").polygon);
  const st2 = createEngineeringState({ seed: 4 });
  startDigging(st2, { position: mk(hangar.e, hangar.n), radiusM: 30 });
  st2.fortifications[0].stage = "standing_trench";
  assertEqual(T.coverAt(hangar, env, st2).coverType, "trench");
  assertEqual(T.coverAt(hangar, env, st2.fortifications).coverType, "trench", "массив фортификаций");
});

test("resolveSoldierCover: стойка лёжа/окопавшись защищает лучше, чем стоя", () => {
  const pos = offsetMeters(REF.antonov_airport_ref.mgrs, 0, -1200).mgrs;
  const res = {};
  for (const st of ["standing", "kneeling", "prone", "dug_in"]) res[st] = T.resolveSoldierCover({ id: "s", position: pos, posture: st }, env);
  assert(res.standing.directFireProtection < res.kneeling.directFireProtection, "с колена лучше стоя");
  assert(res.kneeling.directFireProtection < res.prone.directFireProtection, "лёжа лучше с колена");
  assert(res.prone.directFireProtection < res.dug_in.directFireProtection, "окопавшись лучше лёжа");
  assert(res.prone.hitModifier < res.standing.hitModifier, "hitModifier лёжа ниже");
  assertEqual(res.prone.stance, "prone");
  const forestPos = centroid(zone("moshchun_forest").polygon);
  const fs = T.resolveSoldierCover({ id: "f", position: forestPos, posture: "standing" }, env);
  assertEqual(fs.coverType, "forest");
  assert(fs.directFireProtection > res.standing.directFireProtection, "лес лучше открытого места");
  assertEqual(fs.combatCover, "forest");
  // совместимость с профилями укрытий src/squad_combat.js
  const cc = combatResolveCover({ id: "f", cover: fs.combatCover }, {}, {});
  assert(cc.cover && cc.cover.id === "forest", "combatCover распознаётся squad_combat");
});

suite("terrain_dem: бой «боец против бойца»");

const BILLETS = ["squad_leader", "rifleman", "rifleman", "machine_gunner", "grenadier", "sniper"];
function squad(id, side, pos) {
  return { id, name: id, side, position: pos, suppression: 0,
    soldiers: BILLETS.map((b, i) => createSoldier({ side, billetId: b, seed: 100 + i, id: id + "_" + i })) };
}

test("buildCombatEnvironmentForSquads: реальные позиции, дистанции по парам, укрытия всех живых", () => {
  const arp = REF.antonov_airport_ref;
  const A = squad("A", "zsu", offsetMeters(arp.mgrs, -150, -1000).mgrs);
  const D = squad("B", "rf", offsetMeters(arp.mgrs, 150, -1000).mgrs);
  D.soldiers[5].alive = false;
  const ce = T.buildCombatEnvironmentForSquads(A, D, env, null, {});
  for (const s of [...A.soldiers, ...D.soldiers.slice(0, 5)]) {
    assert(s.position && typeof s.position.mgrs === "string" && typeof s.position.lat === "number", "мировая позиция бойца " + s.id);
    assert(/^36UUB\d{5}\d{5}$/.test(s.position.mgrs), "MGRS 1 м: " + s.position.mgrs);
  }
  const liveA = A.soldiers; const liveD = D.soldiers.slice(0, 5);
  assertEqual(ce.summary.pairs, 30, "6×5 пар");
  assertEqual(ce.pairs.length, 60, "включая ответный огонь");
  for (const p of ce.pairs) {
    const sh = [...A.soldiers, ...D.soldiers].find((s) => s.id === p.shooterId);
    const tg = [...A.soldiers, ...D.soldiers].find((s) => s.id === p.targetId);
    const a = sh.position.utm; const b = tg.position.utm;
    assertNear(p.distanceM, Math.hypot(a.eastingM - b.eastingM, a.northingM - b.northingM), 0.011, "дистанция пары");
  }
  assert(ce.summary.minDistanceM > 200 && ce.summary.maxDistanceM < 400, "диапазон дистанций");
  assert(ce.summary.minDistanceM <= ce.summary.meanDistanceM && ce.summary.meanDistanceM <= ce.summary.maxDistanceM, "средняя между min и max");
  for (const s of [...liveA, ...liveD]) assert(typeof ce.coverBySoldierId[s.id] === "string", "укрытие " + s.id);
  assertEqual(ce.coverBySoldierId.B_5, undefined, "погибший не учитывается");
  assertEqual(ce.summary.losClearRatio, 1, "на открытой ВПП LOS открыта");
  // позиции бойцов различаются (боевой порядок), а не совпадают с центром
  const uniq = new Set(A.soldiers.map((s) => s.position.mgrs));
  assertEqual(uniq.size, A.soldiers.length, "у каждого бойца своя позиция");
});

test("укрытия бойцов по местности и инженерии, LOS через здание и дым блокируется", () => {
  const hangar = zone("antonov_hangar_1");
  const hc = centroid(hangar.polygon);
  // обороняющиеся внутри ангара
  const D = squad("D", "rf", mk(hc.e, hc.n));
  const A = squad("A", "zsu", mk(hc.e, hc.n - 400));
  const ce = T.buildCombatEnvironmentForSquads(A, D, env, null, { defenderFormation: "march" });
  const inBuilding = D.soldiers.filter((s) => ce.coverDetailsBySoldierId[s.id].coverType === "building");
  assert(inBuilding.length >= 1, "хотя бы часть обороняющихся в здании: " + JSON.stringify(ce.coverBySoldierId));

  // стена ангара между стрелками: ставим отделения по разные стороны ангара поперёк
  const A2 = squad("A2", "zsu", mk(hc.e - 250, hc.n));
  const D2 = squad("D2", "rf", mk(hc.e + 250, hc.n));
  const ce2 = T.buildCombatEnvironmentForSquads(A2, D2, env, null, { attackerFormation: "march", defenderFormation: "march" });
  assert(ce2.summary.losClearRatio < 1, "здание перекрывает часть LOS: " + ce2.summary.losClearRatio);
  const blocked = ce2.pairs.find((p) => !p.hasLOS);
  assert(blocked && blocked.blockingPoint, "есть точка перекрытия");

  // дым между открытыми позициями
  const arp = REF.antonov_airport_ref;
  const A3 = squad("A3", "zsu", offsetMeters(arp.mgrs, 0, -1100).mgrs);
  const D3 = squad("D3", "rf", offsetMeters(arp.mgrs, 0, -800).mgrs);
  const clear = T.buildCombatEnvironmentForSquads(A3, D3, env, null, {});
  assertEqual(clear.summary.losClearRatio, 1);
  const mid = offsetMeters(arp.mgrs, 0, -950).mgrs;
  const smoked = T.buildCombatEnvironmentForSquads(A3, D3, env, null, { smokeClouds: [{ centerMgrs: mid, radiusM: 60, density: 1 }] });
  assertEqual(smoked.summary.losClearRatio, 0, "дым перекрывает все пары");
  assert(smoked.pairs.every((p) => p.smokeBlocked && p.smokeTransmittance < 0.05), "пары помечены как закрытые дымом");

  // инженерный окоп обороняющихся
  const st = createEngineeringState({ seed: 5 });
  startDigging(st, { unitId: "D3", position: D3.position, radiusM: 60 });
  st.fortifications[0].stage = "standing_trench";
  const dug = T.buildCombatEnvironmentForSquads(A3, D3, env, st, {});
  for (const s of D3.soldiers) assertEqual(dug.coverBySoldierId[s.id], "trench", "окоп " + s.id);
  for (const s of A3.soldiers) assertEqual(dug.coverBySoldierId[s.id], "open", "атакующие на открытом " + s.id);
});

test("результат передаётся напрямую в resolveSquadEngagement и влияет на бой", () => {
  const arp = REF.antonov_airport_ref;
  const run = (mutate, opts = {}) => {
    const A = squad("A", "zsu", offsetMeters(arp.mgrs, 0, -1100).mgrs);
    const D = squad("D", "rf", offsetMeters(arp.mgrs, 0, -800).mgrs);
    const ce = T.buildCombatEnvironmentForSquads(A, D, env, null, opts);
    if (mutate) mutate(ce);
    return { ce, res: resolveSquadEngagement(A, D, { ...ce, seed: 11 }) };
  };
  const open = run(null);
  assert(open.res.ok, "бой рассчитан");
  assert(open.res.shots.length > 0, "есть выстрелы");
  assertNear(open.res.rangeM, open.ce.summary.meanDistanceM, 60, "дистанция боя по реальным позициям");
  const smoke = run(null, { smokeClouds: [{ centerMgrs: offsetMeters(arp.mgrs, 0, -950).mgrs, radiusM: 60 }] });
  assertEqual(smoke.res.shots.length, 0, "в дыму прямой огонь не ведётся");
  const hits = (r) => r.shots.filter((s) => s.hit).length;
  const covered = run((ce) => { for (const k of Object.keys(ce.coverBySoldierId)) ce.coverBySoldierId[k] = "dugout"; });
  assert(hits(covered.res) <= hits(open.res), "укрытие не увеличивает попадания: " + hits(covered.res) + " vs " + hits(open.res));
  // детерминизм боя с одинаковым seed
  const again = run(null);
  assertEqual(JSON.stringify(again.res.shots), JSON.stringify(open.res.shots), "детерминированный бой");
});

suite("terrain_dem: детерминизм и статические проверки");

test("детерминизм и JSON-сериализуемость дескрипторов зон", () => {
  const e2 = T.createLocalDatasetTerrainEnv("hostomel");
  for (let i = 0; i < 200; i++) {
    const e = 298000 + ((i * 61) % 12000); const n = 5602000 + ((i * 97) % 12000);
    assertEqual(e2.elevationAt(e, n), env.elevationAt(e, n));
  }
  const json = JSON.stringify(T.LOCAL_DATASET_TERRAIN_ZONES);
  const back = JSON.parse(json);
  assertEqual(back.length, T.LOCAL_DATASET_TERRAIN_ZONES.length);
  const kinds = new Set(back.map((z) => z.kind));
  for (const k of ["building", "forest", "treeline", "river", "bridge", "ford", "railway", "level_crossing", "berm", "crater"]) assert(kinds.has(k), "есть зона " + k);
  for (const z of back) {
    assert(z.polygon.length >= 3, z.id + " полигон");
    for (const p of z.polygon) assert(p.mgrs.startsWith("36U") && typeof p.eastingM === "number" && typeof p.lat === "number", z.id + " координаты");
  }
  assertEqual(JSON.stringify(e2.zones), JSON.stringify(env.zones));
});

test("статические проверки: без Math.random, DOM, сеток, запрещённой аббревиатуры", () => {
  const files = ["../src/terrain_dem.js", "./terrain_dem.test.mjs"];
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\.random\s*\(/.test(src), f + ": Math.random");
    assert(!src.includes(forbidden), f + ": запрещённая аббревиатура");
    assert(!/\b(document|window|navigator)\s*\./.test(src), f + ": DOM");
    assert(!new RegExp("h" + "ex", "i").test(src.replace(/0x[0-9a-f]+/gi, "")), f + ": сетка");
    assert(!new RegExp("\\b" + "3" + "D\\b|three\\.js|web" + "gl", "i").test(src), f + ": объёмная графика");
    assert(/AO/.test(src), f + ": используется AO");
  }
});

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[terrain_dem] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
