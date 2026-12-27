// Автономные тесты режимов манёвра, пошагового движения по маршруту и мировых позиций бойцов.
// Запуск: node tests/maneuver_modes.test.mjs
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { suite, test, assert, assertEqual, assertNear, assertThrows } from "./harness.mjs";
import * as M from "../src/mgrs.js";
import * as MM from "../src/maneuver_modes.js";
import * as SOIL from "../src/theater_soil_map.js";

const O = "36UUB0129709498";
const oU = M.toUtm(O);
const at = (e, n) => M.offsetMeters(O, e, n).mgrs;
const rect = (x0, y0, x1, y1) => [at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1)];
const local = (p) => { const u = M.toUtm(p); return [u.eastingM - oU.eastingM, u.northingM - oU.northingM]; };
const RIVER_BOUNDS = { minEasting: oU.eastingM - 60, maxEasting: oU.eastingM + 260, minNorthing: oU.northingM - 200, maxNorthing: oU.northingM + 200 };
const MGRS_1M = /^\d{2}[C-X][A-Z]{2}\d{5}\d{5}$/;

function dist(a, b) { return M.distanceMeters(a, b); }

// ---------------------------------------------------------------- режимы
suite("Режимы манёвра: определения");

test("пять режимов с русскими подписями и параметрами", () => {
  assertEqual(MM.MANEUVER_MODE_LIST.length, 5);
  const labels = { fast: "Быстро", stealth: "Скрытно", contact: "К контакту", assault: "Штурм", withdraw: "Отход" };
  for (const id of MM.MANEUVER_MODE_LIST) {
    const m = MM.MANEUVER_MODES[id];
    assert(m, "нет режима " + id);
    assertEqual(m.labelRu, labels[id]);
    for (const k of ["speedFactor", "fuelFactor", "fatigueFactor", "detectabilityFactor"]) assert(m[k] > 0, id + "." + k);
    assertEqual(typeof m.preferCover, "boolean");
    assert(typeof m.defaultFormation === "string");
  }
  assertEqual(MM.getManeuverMode("Скрытно").id, "stealth");
  assertEqual(MM.getManeuverMode("отход").id, "withdraw");
  assertEqual(MM.getManeuverMode().id, "contact");
  assertThrows(() => MM.getManeuverMode("teleport"));
  const sp = MM.MANEUVER_MODES;
  assert(sp.fast.speedFactor > sp.assault.speedFactor && sp.assault.speedFactor > sp.withdraw.speedFactor);
  assert(sp.withdraw.speedFactor > sp.contact.speedFactor && sp.contact.speedFactor > sp.stealth.speedFactor);
  assert(sp.stealth.detectabilityFactor < sp.contact.detectabilityFactor && sp.contact.detectabilityFactor < sp.fast.detectabilityFactor);
  assert(sp.assault.detectabilityFactor > sp.fast.detectabilityFactor);
  assertEqual(sp.stealth.preferCover, true);
  assertEqual(sp.contact.preferCover, true);
  assertEqual(sp.withdraw.preferCover, true);
  assertEqual(sp.fast.preferCover, false);
  assertEqual(sp.assault.preferCover, false);
});

test("etaLabel: форматы по-русски", () => {
  assertEqual(MM.formatEtaLabel(0.4), "< 1 мин");
  assertEqual(MM.formatEtaLabel(12.2), "12 мин");
  assertEqual(MM.formatEtaLabel(75), "1 ч 15 мин");
  assertEqual(MM.formatEtaLabel(120), "2 ч");
  assertEqual(MM.formatEtaLabel(5, false), "нет пути");
});

// ---------------------------------------------------------------- сравнение режимов
suite("Планирование: сравнение пяти режимов на одном маршруте");

const COV = [{ id: "trees", polygon: rect(20, 30, 180, 50) }];
const ENV = { coverAreas: COV, buildings: [{ id: "house", polygon: rect(90, -60, 110, -40) }] };
const routes = {};
for (const id of MM.MANEUVER_MODE_LIST) routes[id] = MM.planManeuverRoute({ id: "sq1", side: "zsu", position: at(0, 0) }, at(200, 0), id, ENV);

test("все режимы находят путь, точки в WGS-84 + UTM + MGRS 1 м", () => {
  for (const id of MM.MANEUVER_MODE_LIST) {
    const r = routes[id];
    assert(r.ok && r.found, id + " не нашёл путь: " + r.reason);
    assertEqual(r.mode, id);
    assertEqual(r.modeConfig.id, id);
    assert(r.points.length >= 2, id);
    for (const p of r.points) {
      assert(Number.isFinite(p.lat) && Number.isFinite(p.lon), "lat/lon");
      assert(Number.isFinite(p.utm.easting) && Number.isFinite(p.utm.northing), "utm");
      assertEqual(p.utm.zone, 36);
      assertEqual(p.utm.hemisphere, "N");
      assertEqual(p.utm.band, "U");
      assert(MGRS_1M.test(p.mgrs), "MGRS 1 м: " + p.mgrs);
      assertNear(dist(p.mgrs, { lat: p.lat, lon: p.lon }), 0, 1.5, "MGRS согласован с lat/lon");
    }
    assertNear(dist(r.points[0], at(0, 0)), 0, 1.5, "начало маршрута");
    assertNear(dist(r.points[r.points.length - 1], at(200, 0)), 0, 1.5, "конец маршрута");
    assert(/мин|ч/.test(r.etaLabel), "etaLabel " + r.etaLabel);
    assertNear(r.etaMinutes, r.etaSec / 60, 1e-9);
  }
});

test("порядок ETA: fast быстрее всех, stealth медленнее всех", () => {
  const e = (id) => routes[id].etaMinutes;
  assert(e("fast") < e("assault"), "fast < assault");
  assert(e("assault") < e("withdraw"), "assault < withdraw");
  assert(e("withdraw") < e("contact"), "withdraw < contact");
  assert(e("contact") < e("stealth"), "contact < stealth");
  for (const id of MM.MANEUVER_MODE_LIST) {
    const r = routes[id];
    assertNear(r.etaSec, r.baseEtaSec / (MM.MANEUVER_MODES[id].speedFactor * r.soilFactor), 1e-6, id + " ETA = база / (режим × грунт)");
  }
});

test("preferCover: stealth/contact/withdraw идут крытым коридором, fast/assault — напрямую", () => {
  for (const id of ["fast", "assault"]) {
    assertNear(routes[id].distanceM, 200, 0.5, id + " прямой путь");
    assert(routes[id].coverFraction < 0.05, id + " открытый");
    assertEqual(routes[id].preferCover, false);
  }
  for (const id of ["stealth", "contact", "withdraw"]) {
    assert(routes[id].distanceM > 220, id + " обход через укрытие");
    assert(routes[id].coverFraction > 0.5, id + " coverFraction " + routes[id].coverFraction);
    assertEqual(routes[id].preferCover, true);
    const maxN = Math.max(...routes[id].points.map((p) => local(p)[1]));
    assert(maxN > 25, id + " заходит в полосу укрытия");
  }
  const forced = MM.planManeuverRoute({ position: at(0, 0) }, at(200, 0), "stealth", { ...ENV, preferCover: false });
  assertNear(forced.distanceM, 200, 0.5, "env.preferCover перекрывает режим");
});

test("усталость пехоты и заметность соответствуют режимам", () => {
  const f = (id) => routes[id].fatigueDelta;
  assert(f("assault") > f("fast"), "штурм утомляет сильнее быстрого марша");
  assert(f("fast") > f("stealth"), "быстро утомляет сильнее скрытного");
  assert(routes.stealth.detectabilityFactor < routes.withdraw.detectabilityFactor);
  assert(routes.withdraw.detectabilityFactor < routes.fast.detectabilityFactor);
  for (const id of MM.MANEUVER_MODE_LIST) {
    assertEqual(routes[id].fuelLiters, 0, "пехота без топлива");
    assertNear(routes[id].fatigueDelta, routes[id].baseFatigueDelta * MM.MANEUVER_MODES[id].fatigueFactor / routes[id].soilFactor, 1e-9);
  }
});

test("топливо техники: assault > fast > withdraw > contact > stealth на прямом пути", () => {
  const fuel = {};
  for (const id of MM.MANEUVER_MODE_LIST) {
    const r = MM.planManeuverRoute({ position: at(0, 0), vehicleProfileId: "bmp2" }, at(200, 0), id, {});
    assert(r.ok);
    assertEqual(r.moverClass, "tracked");
    assert(r.fuelLiters > 0, id);
    fuel[id] = r.fuelLiters;
  }
  assert(fuel.assault > fuel.fast && fuel.fast > fuel.withdraw && fuel.withdraw > fuel.contact && fuel.contact > fuel.stealth, JSON.stringify(fuel));
});

test("препятствия: обход здания, река только по мосту, форматы позиции", () => {
  const b = MM.planManeuverRoute({ position: { mgrs: at(0, 0) } }, { lat: M.mgrsToLatLon(at(200, 0)).lat, lon: M.mgrsToLatLon(at(200, 0)).lon }, "fast",
    { buildings: [{ id: "blk", polygon: rect(80, -30, 120, 30) }] });
  assert(b.ok && b.distanceM > 200, "обход здания");
  const river = [{ id: "rv", polygon: rect(90, -300, 110, 300) }];
  const noBridge = MM.planManeuverRoute({ position: at(0, 0) }, at(200, 0), "contact", { rivers: river, bounds: RIVER_BOUNDS });
  assertEqual(noBridge.ok, false);
  assertEqual(noBridge.etaLabel, "нет пути");
  assertEqual(noBridge.points.length, 0);
  const bridge = MM.planManeuverRoute({ lat: M.mgrsToLatLon(at(0, 0)).lat, lon: M.mgrsToLatLon(at(0, 0)).lon }, at(200, 0), "contact",
    { rivers: river, bounds: RIVER_BOUNDS, bridges: [{ id: "br", points: [at(80, 40), at(120, 40)], widthM: 8 }] });
  assert(bridge.ok, "мост: " + bridge.reason);
  assert(bridge.usedCrossings.some((c) => c.id === "br"), "использован мост");
  const u = M.toUtm(at(0, 0));
  const byUtm = MM.planManeuverRoute({ position: { easting: u.eastingM, northing: u.northingM, zone: u.zone, hemisphere: "N" } }, at(200, 0), "fast", {});
  assert(byUtm.ok);
  assertNear(byUtm.distanceM, 200, 0.5);
});

test("детерминированность: повторный вызов даёт идентичный результат", () => {
  const a = MM.planManeuverRoute({ position: at(0, 0) }, at(200, 0), "stealth", ENV);
  const b = MM.planManeuverRoute({ position: at(0, 0) }, at(200, 0), "stealth", ENV);
  assertEqual(JSON.stringify(a), JSON.stringify(b));
});

// ---------------------------------------------------------------- грунт
suite("Грунт: theater_soil_map");

test("мягкий грунт снижает soilFactor, увеличивает ETA и расход", () => {
  const unit = { position: at(0, 0) };
  const dry = MM.planManeuverRoute(unit, at(300, 0), "contact", { season: "dry" });
  const wet = MM.planManeuverRoute(unit, at(300, 0), "contact", { season: "wet_rasputitsa" });
  assert(dry.ok && wet.ok);
  const s = SOIL.getSoilAtLatLon(dry.points[0].lat, dry.points[0].lon);
  assertNear(dry.soilFactor, s.trafficability.dry.infantry, 1e-3, "soilFactor = проходимость грунта для пехоты");
  assert(wet.soilFactor < dry.soilFactor, wet.soilFactor + " < " + dry.soilFactor);
  assert(wet.etaMinutes > dry.etaMinutes, "дольше по распутице");
  assert(wet.fatigueDelta > dry.fatigueDelta, "больше усталости по распутице");
  assertEqual(wet.season, "wet_rasputitsa");

  const bmpDry = MM.planManeuverRoute({ position: at(0, 0), profileId: "bmp2" }, at(300, 0), "fast", { season: "dry" });
  const bmpWet = MM.planManeuverRoute({ position: at(0, 0), profileId: "bmp2" }, at(300, 0), "fast", { season: "wet_rasputitsa" });
  const btrWet = MM.planManeuverRoute({ position: at(0, 0), profileId: "btr80" }, at(300, 0), "fast", { season: "wet_rasputitsa" });
  assert(bmpWet.soilFactor < bmpDry.soilFactor);
  assert(bmpWet.etaMinutes > bmpDry.etaMinutes);
  assert(bmpWet.fuelLiters > bmpDry.fuelLiters, "больше топлива по распутице");
  assertEqual(btrWet.moverClass, "wheeled");
  assert(btrWet.soilFactor < bmpWet.soilFactor, "колёсная техника теряет больше гусеничной");

  const firm = MM.planManeuverRoute(unit, at(300, 0), "contact", { soilAt: () => 1.0 });
  const soft = MM.planManeuverRoute(unit, at(300, 0), "contact", { soilAt: () => 0.4 });
  assertNear(firm.soilFactor, 1, 1e-9);
  assertNear(soft.soilFactor, 0.4, 1e-9);
  assert(soft.etaMinutes > firm.etaMinutes * 2, "soilAt напрямую задаёт коэффициент");
  assert(soft.fatigueDelta > firm.fatigueDelta);
});

// ---------------------------------------------------------------- погода / распутица / классы подвижности
suite("Погода, распутица и классы подвижности");

test("состояние грунта определяется из env.weather / ground / rasputitsa / season, по умолчанию dry", () => {
  assertEqual(MM.resolveGroundState({}).state, "dry");
  assertEqual(MM.resolveGroundState({ weather: "rain" }).state, "wet");
  assertEqual(MM.resolveGroundState({ weather: "дождь" }).state, "wet");
  assertEqual(MM.resolveGroundState({ weather: "snow" }).state, "frozen");
  assertEqual(MM.resolveGroundState({ weather: "freeze" }).state, "frozen");
  assertEqual(MM.resolveGroundState({ weather: "thaw-rasputitsa" }).state, "mud");
  assertEqual(MM.resolveGroundState({ weather: "распутица" }).state, "mud");
  assertEqual(MM.resolveGroundState({ weather: { ground: { state: "wet" } } }).state, "wet");
  assertEqual(MM.resolveGroundState({ weather: { precipitation: { kind: "rain" } } }).state, "wet");
  assertEqual(MM.resolveGroundState({ weather: { precipitation: { kind: "snow" } } }).state, "frozen");
  assertEqual(MM.resolveGroundState({ rasputitsa: true }).state, "mud");
  assertEqual(MM.resolveGroundState({ ground: "mud" }).state, "mud");
  assertEqual(MM.resolveGroundState({ season: "wet_rasputitsa" }).state, "mud");
  assertEqual(MM.resolveGroundState({ season: "frozen" }).state, "frozen");
  assertEqual(MM.resolveGroundState({ weather: { temperatureC: -12 } }).state, "frozen");
  const plain = MM.planManeuverRoute({ position: at(0, 0) }, at(300, 0), "contact", {});
  assertEqual(plain.groundState, "dry");
  assertEqual(plain.groundMultiplier, 1);
  assert(plain.ok);
});

test("коэффициенты состояния грунта совпадают с правилами wargamer-lab (вне дорог)", () => {
  const off = MM.GROUND_STATE_MULTIPLIERS.offroad;
  assertEqual(off.vehicle.dry, 1); assertEqual(off.vehicle.wet, 0.6); assertEqual(off.vehicle.frozen, 1); assertEqual(off.vehicle.mud, 0.4);
  assertEqual(off.infantry.dry, 1); assertEqual(off.infantry.wet, 0.9); assertEqual(off.infantry.frozen, 1); assertEqual(off.infantry.mud, 0.75);
  const rd = MM.GROUND_STATE_MULTIPLIERS.road;
  assertEqual(rd.vehicle.dirt.mud, 0.3); assertEqual(rd.vehicle.firm.wet, 0.6); assertEqual(rd.infantry.dirt.mud, 0.8);
});

test("дождь и распутица снижают soilFactor, увеличивают ETA и усталость пехоты", () => {
  const u = { position: at(0, 0) };
  const dry = MM.planManeuverRoute(u, at(300, 0), "contact", { weather: "dry" });
  const rain = MM.planManeuverRoute(u, at(300, 0), "contact", { weather: "rain" });
  const snow = MM.planManeuverRoute(u, at(300, 0), "contact", { weather: "snow" });
  const rasp = MM.planManeuverRoute(u, at(300, 0), "contact", { weather: "thaw-rasputitsa" });
  for (const r of [dry, rain, snow, rasp]) assert(r.ok);
  assertNear(rain.groundMultiplier, 0.9, 1e-9);
  assertNear(rasp.groundMultiplier, 0.75, 1e-9);
  assertNear(snow.groundMultiplier, 1, 1e-9, "мёрзлый как сухой по скорости");
  assertNear(rain.soilFactor, rain.soilTrafficability * 0.9, 1e-3);
  assert(rain.soilFactor < dry.soilFactor, "дождь хуже сухого");
  assert(rasp.soilFactor < rain.soilFactor, "распутица хуже дождя");
  assert(rain.etaMinutes > dry.etaMinutes);
  assert(rasp.etaMinutes > rain.etaMinutes);
  assert(rain.fatigueDelta > dry.fatigueDelta, "дождь: больше усталости");
  assert(rasp.fatigueDelta > rain.fatigueDelta, "распутица: больше усталости");
  assertEqual(rasp.season, "wet_rasputitsa", "распутица берёт сезонную проходимость почвы");
  assertEqual(snow.season, "frozen");
  const flag = MM.planManeuverRoute(u, at(300, 0), "contact", { rasputitsa: true });
  assertNear(flag.soilFactor, rasp.soilFactor, 1e-9, "env.rasputitsa = true эквивалентно распутице");
});

test("техника в распутицу: soilFactor, ETA и fuelLiters; колёсная теряет больше гусеничной", () => {
  const bmp = { position: at(0, 0), profileId: "bmp2" };
  const btr = { position: at(0, 0), profileId: "btr80" };
  const res = {};
  for (const [k, u] of [["bmp", bmp], ["btr", btr]]) {
    res[k] = {};
    for (const w of ["dry", "rain", "snow", "thaw-rasputitsa"]) res[k][w] = MM.planManeuverRoute(u, at(300, 0), "fast", { weather: w });
    const d = res[k];
    for (const w of ["dry", "rain", "snow", "thaw-rasputitsa"]) assert(d[w].ok && d[w].fuelLiters > 0, k + " " + w);
    assertNear(d.rain.groundMultiplier, 0.6, 1e-9);
    assertNear(d["thaw-rasputitsa"].groundMultiplier, 0.4, 1e-9);
    assert(d.rain.soilFactor < d.dry.soilFactor && d["thaw-rasputitsa"].soilFactor < d.rain.soilFactor, k);
    assert(d.rain.etaMinutes > d.dry.etaMinutes && d["thaw-rasputitsa"].etaMinutes > d.rain.etaMinutes, k + " ETA");
    assert(d.rain.fuelLiters > d.dry.fuelLiters && d["thaw-rasputitsa"].fuelLiters > d.rain.fuelLiters, k + " топливо");
  }
  assertEqual(res.bmp.dry.moverClass, "tracked");
  assertEqual(res.btr.dry.moverClass, "wheeled");
  const lossTracked = res.bmp["thaw-rasputitsa"].soilFactor / res.bmp.dry.soilFactor;
  const lossWheeled = res.btr["thaw-rasputitsa"].soilFactor / res.btr.dry.soilFactor;
  assert(lossWheeled < lossTracked, "колёсная теряет больше в распутицу: " + lossWheeled + " vs " + lossTracked);
  const fuelRiseTracked = res.bmp["thaw-rasputitsa"].fuelLiters / res.bmp.dry.fuelLiters;
  const fuelRiseWheeled = res.btr["thaw-rasputitsa"].fuelLiters / res.btr.dry.fuelLiters;
  assert(fuelRiseWheeled > fuelRiseTracked, "рост расхода топлива у колёсной выше");
});

test("класс подвижности: unit.chassis / env.mobilityClass / unit.mobility", () => {
  assertEqual(MM.resolveMobilityClass({}, {}, "bmp2"), "tracked");
  assertEqual(MM.resolveMobilityClass({}, {}, "btr80"), "wheeled");
  assertEqual(MM.resolveMobilityClass({}, {}, "soldier"), "infantry");
  assertEqual(MM.resolveMobilityClass({ chassis: "wheeled" }, {}, "bmp2"), "wheeled");
  assertEqual(MM.resolveMobilityClass({}, { mobilityClass: "tracked" }, "btr80"), "tracked");
  assertEqual(MM.resolveMobilityClass({ mobility: "foot" }, {}, "soldier"), "infantry");
  const asWheeled = MM.planManeuverRoute({ position: at(0, 0), profileId: "bmp2", chassis: "wheeled" }, at(300, 0), "fast", { weather: "thaw-rasputitsa" });
  const asTracked = MM.planManeuverRoute({ position: at(0, 0), profileId: "bmp2" }, at(300, 0), "fast", { weather: "thaw-rasputitsa" });
  assertEqual(asWheeled.moverClass, "wheeled");
  assert(asWheeled.soilTrafficability < asTracked.soilTrafficability, "класс подвижности меняет выборку проходимости почвы");
});

test("дороги и температура: мощёная дорога не зависит от грязи, сильный мороз замедляет пехоту", () => {
  const bmp = { position: at(0, 0), profileId: "bmp2" };
  const paved = MM.planManeuverRoute(bmp, at(300, 0), "fast", { weather: "thaw-rasputitsa", roadClass: "paved", surface: "asphalt" });
  const dirtRoad = MM.planManeuverRoute(bmp, at(300, 0), "fast", { weather: "thaw-rasputitsa", roadClass: "dirt" });
  assertEqual(paved.groundMultiplier, 1);
  assertEqual(dirtRoad.groundMultiplier, 0.3);
  assertEqual(paved.roadClass, "paved");
  const inf = { position: at(0, 0) };
  const normal = MM.planManeuverRoute(inf, at(300, 0), "contact", { weather: { ground: "frozen", temperatureC: -10 } });
  const cold = MM.planManeuverRoute(inf, at(300, 0), "contact", { weather: { ground: "frozen", temperatureC: -20 } });
  const severe = MM.planManeuverRoute(inf, at(300, 0), "contact", { temperatureC: -30, ground: "frozen" });
  assertEqual(cold.temperatureFactor, 0.9);
  assertEqual(severe.temperatureFactor, 0.8);
  assert(cold.etaMinutes > normal.etaMinutes && severe.etaMinutes > cold.etaMinutes);
  const vehCold = MM.planManeuverRoute(bmp, at(300, 0), "fast", { temperatureC: -30, ground: "frozen" });
  assertEqual(vehCold.temperatureFactor, 1, "температурная поправка только для пехоты");
});

// ---------------------------------------------------------------- пошаговое движение
suite("Пошаговое движение stepUnitAlongRoute");

test("несколько ходов: позиция вдоль ломаной, монотонный остаток, сумма расхода, прибытие", () => {
  const unit = { id: "sq", side: "zsu", position: at(0, 0), fatigue: 10, soldiers: [
    { id: "s1", billetId: "squad_leader", statuses: { casualtyStatus: "healthy" } },
    { id: "s2", billetId: "rifleman", statuses: { casualtyStatus: "healthy" } },
    { id: "s3", billetId: "machine_gunner", statuses: { casualtyStatus: "healthy" } },
  ] };
  const route = MM.planManeuverRoute(unit, at(200, 0), "stealth", ENV);
  assert(route.ok && route.points.length >= 3, "ломаный маршрут через укрытие");
  const total = route.distanceM;
  let rem = route;
  let prevRemDist = Infinity;
  let prevRemEta = Infinity;
  let travelled = 0;
  let fatigueSum = 0;
  let turns = 0;
  let arrived = false;
  const dt = 1;
  while (!arrived && turns < 50) {
    const before = unit.position;
    const s = MM.stepUnitAlongRoute(unit, rem, dt);
    turns += 1;
    travelled += s.movedDistanceM;
    fatigueSum += s.fatigueAdded;
    assert(MGRS_1M.test(unit.position.mgrs), "MGRS 1 м на шаге " + turns);
    assertNear(dist(unit.position.mgrs, unit.position), 0, 1.5);
    assert(s.remainingDistanceM < prevRemDist, "остаток пути убывает");
    assert(s.remainingEtaMinutes <= prevRemEta + 1e-9, "остаток ETA не растёт");
    assertNear(travelled + s.remainingDistanceM, total, 1e-6, "пройдено + остаток = длина маршрута");
    // пройденное расстояние от старта по прямой не больше пройденного вдоль пути
    assert(dist(at(0, 0), unit.position) <= travelled + 1.5);
    assert(dist(before, unit.position) <= s.movedDistanceM + 1e-6);
    // позиция лежит на полилинии маршрута
    let best = Infinity;
    for (let i = 0; i + 1 < route.points.length; i++) {
      const a = local(route.points[i]); const b = local(route.points[i + 1]); const p = local(unit.position);
      const dx = b[0] - a[0]; const dy = b[1] - a[1]; const l2 = dx * dx + dy * dy;
      let tt = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
      tt = Math.max(0, Math.min(1, tt));
      best = Math.min(best, Math.hypot(p[0] - a[0] - tt * dx, p[1] - a[1] - tt * dy));
    }
    assert(best < 0.01, "точка на маршруте, отклонение " + best);
    assert(Array.isArray(s.soldiers) && s.soldiers.length === 3, "бойцы обновлены");
    prevRemDist = s.remainingDistanceM;
    prevRemEta = s.remainingEtaMinutes;
    rem = s.remainingRoute;
    arrived = s.arrived;
    if (!arrived) {
      assert(s.remainingPoints.length >= 2);
      assertNear(dist(s.remainingPoints[0], unit.position), 0, 0.01, "остаток начинается с текущей позиции");
      assert(s.remainingEtaLabel !== "нет пути");
    } else {
      assertEqual(s.remainingDistanceM, 0);
      assertEqual(s.remainingEtaMinutes, 0);
      assertEqual(s.remainingPoints.length, 0);
    }
  }
  assert(arrived, "прибыл");
  assert(turns >= 3, "несколько ходов: " + turns);
  assertNear(travelled, total, 1e-6, "сумма шагов = длина маршрута");
  assertNear(dist(unit.position, at(200, 0)), 0, 0.01, "в цели");
  assertNear(fatigueSum, route.fatigueDelta, 1e-6, "сумма усталости = усталость маршрута");
  assertNear(unit.fatigue, 10 + route.fatigueDelta, 1e-6);
});

test("топливо техники списывается пропорционально и суммируется; шаг больше остатка — прибытие", () => {
  const unit = { position: at(0, 0), profileId: "btr80", fuelLiters: 100 };
  const route = MM.planManeuverRoute(unit, at(600, 0), "fast", {});
  assert(route.ok && route.fuelLiters > 0);
  const s1 = MM.stepUnitAlongRoute(unit, route, 0.5);
  assert(!s1.arrived);
  assertNear(s1.fuelUsedLiters, route.fuelLiters * (s1.movedDistanceM / route.distanceM), 1e-9);
  assertNear(unit.fuelLiters, 100 - s1.fuelUsedLiters, 1e-9);
  const s2 = MM.stepUnitAlongRoute(unit, s1.remainingRoute, 1000);
  assert(s2.arrived);
  assertNear(s1.fuelUsedLiters + s2.fuelUsedLiters, route.fuelLiters, 1e-9);
  assertNear(unit.fuelLiters, 100 - route.fuelLiters, 1e-9);
  const low = { position: at(0, 0), profileId: "btr80", fuel: 0.01 };
  MM.stepUnitAlongRoute(low, route, 1000);
  assertEqual(low.fuel, 0, "топливо не уходит ниже нуля");
});

test("нулевой шаг, нулевой маршрут и отсутствие пути обрабатываются безопасно", () => {
  const unit = { position: at(0, 0) };
  const route = MM.planManeuverRoute(unit, at(200, 0), "contact", {});
  const s0 = MM.stepUnitAlongRoute(unit, route, 0);
  assertEqual(s0.movedDistanceM, 0);
  assert(!s0.arrived);
  assertNear(dist(unit.position, at(0, 0)), 0, 1e-6);
  const same = MM.planManeuverRoute(unit, at(0, 0), "contact", {});
  const ss = MM.stepUnitAlongRoute(unit, same, 5);
  assert(ss.arrived);
  assertEqual(ss.remainingDistanceM, 0);
  const none = MM.planManeuverRoute(unit, at(200, 0), "contact", { rivers: [{ id: "rv", polygon: rect(90, -300, 110, 300) }], bounds: RIVER_BOUNDS });
  const sn = MM.stepUnitAlongRoute(unit, none, 5);
  assertEqual(sn.arrived, false);
  assertEqual(sn.movedDistanceM, 0);
  assertEqual(sn.remainingRoute, null);
});

test("метаданные позиции сохраняются, строковая позиция заменяется объектом", () => {
  const unit = { position: { mgrs: at(0, 0), label: "исх" } };
  const route = MM.planManeuverRoute(unit, at(100, 0), "fast", {});
  MM.stepUnitAlongRoute(unit, route, 0.2);
  assertEqual(unit.position.label, "исх");
  const u2 = { position: at(0, 0) };
  MM.stepUnitAlongRoute(u2, route, 0.2);
  assert(typeof u2.position === "object" && MGRS_1M.test(u2.position.mgrs));
});

// ---------------------------------------------------------------- боевые порядки
suite("Мировые позиции бойцов updateSoldiersWorldPositions");

const BILLETS = ["squad_leader", "machine_gunner", "grenadier", "rifleman", "rifleman", "rifleman", "platoon_medic", "rifleman"];
function squad(extra = {}) {
  return {
    id: "sq", position: O,
    soldiers: BILLETS.map((b, i) => ({ id: "s" + i, billetId: b, statuses: { casualtyStatus: "healthy", fatigue: 0 } })),
    ...extra,
  };
}
function offsets(unit, out) {
  const a = M.toUtm(unit.position);
  return out.map((o) => { const u = M.toUtm(o.position); return [u.eastingM - a.eastingM, u.northingM - a.northingM]; });
}

test("все строи: живые бойцы получают MGRS 1 м, разнесены, обратный пересчёт в пределах 1,5 м", () => {
  for (const f of ["defense", "offense", "advance", "march", "withdraw", "stealth", "оборона", "наступление", "марш", "отход", "скрытно"]) {
    const u = squad();
    const out = MM.updateSoldiersWorldPositions(u, 30, f);
    assertEqual(out.length, 8, f);
    for (const o of out) {
      assert(o.alive);
      assert(MGRS_1M.test(o.position.mgrs), f + " " + o.position.mgrs);
      assertNear(dist(o.position.mgrs, { lat: o.position.lat, lon: o.position.lon }), 0, 1.5, f + " round-trip");
      const back = M.mgrsToLatLon(o.position.mgrs);
      assertNear(M.distanceMeters(back, o.position), 0, 1.5);
    }
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) assert(dist(out[i].position, out[j].position) >= 1.5, f + " бойцы не совпадают");
    }
    const spread = Math.max(...out.map((o) => dist(o.position, u.position)));
    assert(spread >= 4, f + " строй не стянут в центр: " + spread);
  }
});

test("поворот строя: bearing 0° и 90° поворачивают смещения на 90°", () => {
  for (const f of ["defense", "offense", "march", "withdraw", "stealth"]) {
    const u0 = squad();
    const o0 = offsets(u0, MM.updateSoldiersWorldPositions(u0, 0, f));
    const u9 = squad();
    const o9 = offsets(u9, MM.updateSoldiersWorldPositions(u9, 90, f));
    for (let i = 0; i < o0.length; i++) {
      // поворот на 90° по часовой: (E, N) -> (N, -E)
      assertNear(o9[i][0], o0[i][1], 1e-6, f + " E");
      assertNear(o9[i][1], -o0[i][0], 1e-6, f + " N");
    }
  }
  const u = squad();
  const out = MM.updateSoldiersWorldPositions(u, 0, "march");
  const off = offsets(u, out);
  const north = off.map((p) => p[1]);
  assert(Math.max(...north) - Math.min(...north) > 25, "колонна вытянута вдоль направления");
  assert(Math.max(...off.map((p) => Math.abs(p[0]))) <= 1.5, "колонна узкая");
});

test("оборона — широкая линия поперёк направления, командир в центре; наступление — клин", () => {
  const u = squad();
  const out = MM.updateSoldiersWorldPositions(u, 0, "defense");
  const off = offsets(u, out);
  assert(Math.max(...off.map((p) => p[0])) - Math.min(...off.map((p) => p[0])) >= 30, "широкий фронт");
  const leader = out.find((o) => o.id === "s0");
  assert(Math.abs(leader.offsetRightM) < 1e-9, "командир в центре");
  const mg = out.find((o) => o.id === "s1");
  assert(Math.abs(mg.offsetRightM) >= 6, "пулемёт на фланге");

  const u2 = squad();
  const o2 = MM.updateSoldiersWorldPositions(u2, 0, "offense");
  const lead = o2.find((o) => o.id === "s0");
  for (const o of o2) if (o !== lead) assert(o.offsetForwardM < lead.offsetForwardM, "клин: остальные позади головного");
});

test("погибшие бойцы остаются на месте падения, живые перемещаются со строем", () => {
  const u = squad();
  MM.updateSoldiersWorldPositions(u, 0, "defense");
  const fallen = at(-3, 7);
  u.soldiers[3].position = { ...M.describePosition(fallen) };
  u.soldiers[3].statuses.casualtyStatus = "dead";
  u.soldiers[4].alive = false;
  const fallen4 = JSON.stringify(u.soldiers[4].position);
  u.soldiers[5].status = "KIA";
  const fallen5 = JSON.stringify(u.soldiers[5].position);
  const before1 = JSON.stringify(u.soldiers[1].position);
  u.position = at(100, 100);
  const out = MM.updateSoldiersWorldPositions(u, 90, "march");
  assertEqual(u.soldiers[3].position.mgrs, M.describePosition(fallen).mgrs, "KIA по casualtyStatus");
  assertEqual(JSON.stringify(u.soldiers[4].position), fallen4, "alive=false");
  assertEqual(JSON.stringify(u.soldiers[5].position), fallen5, "status KIA");
  assert(JSON.stringify(u.soldiers[1].position) !== before1, "живой переместился");
  assertNear(dist(u.soldiers[1].position, u.position) < 60 ? 0 : 1, 0, 0, "живой рядом с новым центром");
  assertEqual(out.filter((o) => !o.alive).length, 3);
  assertEqual(out.filter((o) => o.alive).length, 5);
  // 5 живых получили 5 различных слотов
  const live = out.filter((o) => o.alive);
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) assert(dist(live[i].position, live[j].position) >= 1.5);
});

test("детерминированность позиций бойцов", () => {
  const a = squad(); const b = squad();
  MM.updateSoldiersWorldPositions(a, 123, "stealth");
  MM.updateSoldiersWorldPositions(b, 123, "stealth");
  assertEqual(JSON.stringify(a.soldiers), JSON.stringify(b.soldiers));
});

// ---------------------------------------------------------------- статика
suite("Статика");

test("0 Math.random, 0 запрещённой аббревиатуры, 0 DOM, 0 гексов, 0 3D", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const f of [path.join(here, "../src/maneuver_modes.js"), fileURLToPath(import.meta.url)]) {
    const src = fs.readFileSync(f, "utf8");
    assert(!src.includes("Math." + "random("), "Math.random in " + f);
    assert(!src.includes(String.fromCharCode(0x411, 0x420, 0x41e)), "запрещённая аббревиатура in " + f);
    const domRe = new RegExp("\\b(" + ["win" + "dow", "docu" + "ment", "can" + "vas"].join("|") + ")\\b");
    assert(!domRe.test(src.replace(/без DOM/g, "")), "DOM in " + f);
    assert(!new RegExp("h" + "ex", "i").test(src), "гексы in " + f);
    assert(!new RegExp("web" + "gl|thr" + "ee\.js", "i").test(src), "3D in " + f);
  }
  const mod = fs.readFileSync(path.join(here, "../src/maneuver_modes.js"), "utf8");
  assert(/from "\.\/mgrs_pathfinding\.js"/.test(mod), "интеграция маршрутизатора");
  assert(/from "\.\/theater_soil_map\.js"/.test(mod), "интеграция грунтов");
  assert(/from "\.\/mgrs\.js"/.test(mod), "интеграция MGRS");
});


// ---------------------------------------------------------------- застревание техники и посегментный маршрут
suite("Застревание техники в грязи и самовытаскивание");

const FLOOD = {
  soilClass: "river_floodplain_alluvial",
  trafficability: {
    dry: { wheeled: 0.55, tracked: 0.72, infantry: 0.88 },
    wet_rasputitsa: { wheeled: 0.14, tracked: 0.36, infantry: 0.52 },
    frozen: { wheeled: 0.62, tracked: 0.8, infantry: 0.86 },
  },
};
const floodSoilAt = () => FLOOD;
const xOfOrigin = (p) => M.toUtm(p).eastingM - oU.eastingM;

test("пехота никогда не застревает, даже в глубокой пойменной грязи", () => {
  const inf = { id: "inf", position: at(0, 0) };
  for (const ground of ["mud", "wet", "распутица"]) {
    const r = MM.evaluateBoggingRisk(inf, { soilClass: "river_floodplain_alluvial", surface: "offroad" }, { ground });
    assertEqual(r.canBog, false);
    assertEqual(r.riskPerKm, 0);
    assertEqual(r.mobilityClass, "infantry");
  }
  const unit = { id: "inf", position: at(0, 0) };
  const env = { ground: "mud", soilAt: floodSoilAt, seed: 1 };
  let route = MM.planManeuverRoute(unit, at(800, 0), "fast", env);
  assert(route.segments.every((s) => s.boggingRisk === 0), "у пехоты boggingRisk = 0");
  for (let t = 0; t < 40 && route; t++) {
    const s = MM.stepUnitAlongRoute(unit, route, 3, env);
    assert(!unit.bogged || !unit.bogged.active, "пехота не застряла");
    assert(s.boggingEvent !== "bogged");
    if (s.arrived) break;
    route = s.remainingRoute;
  }
});

test("техника не застревает на твёрдой дороге, сухом и промёрзшем грунте", () => {
  const btr = { id: "btr", position: at(0, 0), profileId: "btr80" };
  const bmp = { id: "bmp", position: at(0, 0), profileId: "bmp2" };
  for (const u of [btr, bmp]) {
    for (const surface of ["asphalt", "road", "paved", "concrete", "highway"]) {
      const r = MM.evaluateBoggingRisk(u, { soilClass: "river_floodplain_alluvial", surface }, { ground: "mud" });
      assertEqual(r.riskPerKm, 0, surface);
      assertEqual(r.canBog, false, surface);
    }
    assertEqual(MM.evaluateBoggingRisk(u, { soilClass: "river_floodplain_alluvial" }, { ground: "mud", onRoad: true }).riskPerKm, 0);
    assertEqual(MM.evaluateBoggingRisk(u, { soilClass: "river_floodplain_alluvial", surface: "offroad" }, { ground: "dry" }).riskPerKm, 0);
    assertEqual(MM.evaluateBoggingRisk(u, { soilClass: "river_floodplain_alluvial", surface: "offroad" }, { ground: "frozen" }).riskPerKm, 0);
    assertEqual(MM.evaluateBoggingRisk(u, { soilClass: "sivash_saline_marsh", surface: "offroad" }, { season: "dry" }).riskPerKm, 0);
  }
  // движение по асфальту в распутицу: ни одного застревания
  for (let seed = 1; seed <= 30; seed++) {
    const unit = { id: "btr" + seed, position: at(0, 0), profileId: "btr80" };
    const env = { ground: "mud", surface: "asphalt", soilAt: floodSoilAt, seed };
    let route = MM.planManeuverRoute(unit, at(1500, 0), "fast", env);
    assert(route.segments.every((s) => s.boggingRisk === 0 && s.surface === "asphalt"));
    for (let t = 0; t < 30; t++) {
      const s = MM.stepUnitAlongRoute(unit, route, 4, env);
      assert(s.boggingEvent !== "bogged", "асфальт: застревание seed " + seed);
      if (s.arrived) break;
      route = s.remainingRoute;
    }
  }
});

test("в распутице на пойме колёсная техника застревает заметно чаще гусеничной (серия сидов)", () => {
  const count = (profileId) => {
    let n = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const unit = { id: profileId, position: at(0, 0), profileId };
      const env = { ground: "mud", soilAt: floodSoilAt, seed };
      let route = MM.planManeuverRoute(unit, at(1200, 0), "fast", env);
      let hit = false;
      for (let t = 0; t < 60; t++) {
        const s = MM.stepUnitAlongRoute(unit, route, 5, env);
        if (s.boggingEvent === "bogged") { hit = true; break; }
        if (s.arrived) break;
        route = s.remainingRoute;
      }
      if (hit) n++;
    }
    return n;
  };
  const wheeled = count("btr80") + count("ural_4320");
  const tracked = count("bmp2") + count("t72b");
  console.log("        застреваний на 200 прогонов: колёсные " + wheeled + ", гусеничные " + tracked);
  assert(wheeled > tracked * 1.5, "колёсные застревают заметно чаще: " + wheeled + " vs " + tracked);
  assert(tracked > 0, "гусеничные тоже иногда застревают");
  const rw = MM.evaluateBoggingRisk({ profileId: "btr80" }, { soilClass: "river_floodplain_alluvial", surface: "offroad" }, { ground: "mud" });
  const rt = MM.evaluateBoggingRisk({ profileId: "bmp2" }, { soilClass: "river_floodplain_alluvial", surface: "offroad" }, { ground: "mud" });
  assert(rw.riskPerKm >= rt.riskPerKm * 2 && rw.riskPerKm <= rt.riskPerKm * 3.2, "риск колёсной ~2–3× гусеничной");
  const loaded = MM.evaluateBoggingRisk({ profileId: "btr80", loadRatio: 1 }, { soilClass: "river_floodplain_alluvial", surface: "offroad" }, { ground: "mud" });
  assert(loaded.riskPerKm > rw.riskPerKm, "загруженная машина вязнет сильнее");
});

function bogOnce(profileId, seedStart = 1) {
  for (let seed = seedStart; seed < seedStart + 400; seed++) {
    const unit = { id: profileId + "-" + seed, name: profileId, position: at(0, 0), profileId };
    const env = { ground: "mud", soilAt: floodSoilAt, seed };
    let route = MM.planManeuverRoute(unit, at(1500, 0), "fast", env);
    for (let t = 0; t < 80; t++) {
      const s = MM.stepUnitAlongRoute(unit, route, 5, env);
      if (s.boggingEvent === "bogged") return { unit, route: s.remainingRoute, step: s, env, seed };
      if (s.arrived) break;
      route = s.remainingRoute;
    }
  }
  throw new Error("не удалось получить застревание " + profileId);
}

test("нормативное время самовытаскивания: лёгкое 15–25 мин, тяжёлое 30–45+ мин", () => {
  const seen = { light: [], heavy: [] };
  for (const profileId of ["btr80", "ural_4320", "bmp2", "t72b"]) {
    for (let k = 0; k < 6; k++) {
      const b = bogOnce(profileId, 1 + k * 7);
      const st = b.unit.bogged;
      assert(st && st.active, "состояние bogged");
      assert(["light", "heavy"].includes(st.severity));
      assert(["self_recovery_log", "winch", "track_mats"].includes(st.method));
      assertEqual(st.methodRu, MM.RECOVERY_METHODS_RU[st.method]);
      assertEqual(st.remainingMin, st.totalMin);
      assertEqual(st.elapsedMin, 0);
      if (st.severity === "light") { assert(st.totalMin >= 15 && st.totalMin <= 25, "лёгкое " + st.totalMin); seen.light.push(st.totalMin); }
      else { assert(st.totalMin >= 30 && st.totalMin <= 60, "тяжёлое " + st.totalMin); seen.heavy.push(st.totalMin); }
      assert(b.step.logEntries.some((x) => /застревание/.test(x) && x.includes(b.unit.position.mgrs)), "журнал с MGRS");
      assertEqual(b.step.arrived, false);
    }
  }
  // лёгкое: влажный суглинок; тяжёлое: пойма в распутицу
  const light = MM.evaluateBoggingRisk({ profileId: "bmp2" }, { soilClass: "gray_forest_loam", surface: "offroad" }, { ground: "wet" });
  assertEqual(light.severity, "light");
  const heavy = MM.evaluateBoggingRisk({ profileId: "btr80" }, { soilClass: "river_floodplain_alluvial", surface: "offroad" }, { ground: "mud" });
  assertEqual(heavy.severity, "heavy");
  assert(seen.light.length + seen.heavy.length > 0);
  assert(seen.heavy.length > 0, "есть тяжёлые застревания");
});

test("перенос самовытаскивания на следующие ходы: техника обездвижена до освобождения", () => {
  const b = bogOnce("bmp2");
  const unit = b.unit;
  const pos0 = unit.position.mgrs;
  const total = unit.bogged.totalMin;
  let spent = 0;
  let turns = 0;
  const env = { ...b.env };
  let route = b.route;
  while (unit.bogged.active && turns < 20) {
    const s = MM.stepUnitAlongRoute(unit, route, 10, env);
    turns++;
    if (s.boggingEvent === "recovering") {
      assertEqual(s.movedDistanceM, 0);
      assertEqual(unit.position.mgrs, pos0, "застрявшая техника не двигается");
      assertEqual(s.bogged.active, true);
      assert(s.logEntries.some((x) => /самовытаскивание/.test(x) && /осталось/.test(x)));
      spent += 10;
      route = s.remainingRoute;
    } else {
      assertEqual(s.boggingEvent, "freed");
      break;
    }
  }
  assert(turns >= 2, "норматив больше одного хода по 10 мин: " + total);
  assert(spent < total + 1e-6);
});

test("буксировка и сапёры ускоряют вытаскивание в 1,6–2,0 раза", () => {
  const mk = () => ({ id: "v", name: "БТР", bogged: { active: true, severity: "heavy", method: "winch", methodRu: "лебёдка", totalMin: 42, remainingMin: 42, elapsedMin: 0, soilClass: "river_floodplain_alluvial", assistedBy: null } });
  const timeToFree = (assist) => {
    const u = mk();
    let t = 0;
    for (let i = 0; i < 100 && u.bogged.active; i++) {
      const r = MM.advanceSelfRecovery(u, 1, assist ? { assist } : {});
      t += r.consumedMin;
    }
    return t;
  };
  const base = timeToFree(null);
  const tow = timeToFree("tow");
  const eng = timeToFree("engineers");
  assertNear(base, 42, 1e-6);
  assert(base / tow >= 1.6 && base / tow <= 2.0, "буксировка " + (base / tow));
  assert(base / eng >= 1.6 && base / eng <= 2.0, "сапёры " + (base / eng));
  assert(eng < tow, "сапёры чуть быстрее буксировки");
});

test("освобождение и продолжение движения на остаток хода", () => {
  const b = bogOnce("btr80");
  const unit = b.unit;
  const env = { ...b.env, boggingEnabled: false };
  let route = b.route;
  // довести до почти свободного состояния
  while (unit.bogged.active && unit.bogged.remainingMin > 6) {
    const s = MM.stepUnitAlongRoute(unit, route, 5, env);
    if (s.boggingEvent !== "recovering") break;
    route = s.remainingRoute;
  }
  assert(unit.bogged.active, "ещё застряла");
  const rem = unit.bogged.remainingMin;
  const before = unit.position.mgrs;
  const dt = rem + 12;
  const s = MM.stepUnitAlongRoute(unit, route, dt, env);
  assertEqual(s.boggingEvent, "freed");
  assertEqual(unit.bogged.active, false);
  assertEqual(unit.bogged.remainingMin, 0);
  assertNear(s.recovery.consumedMin, rem, 1e-6);
  assertNear(s.recovery.leftoverMin, 12, 1e-6);
  assert(s.movedDistanceM > 0, "после освобождения продолжает движение");
  assert(unit.position.mgrs !== before);
  assert(s.logEntries.some((x) => /освободилась из грязи/.test(x) && /продолжать движение/.test(x)));
  assert(MGRS_1M.test(unit.position.mgrs));
});

test("JSON round-trip unit.bogged и детерминизм по сиду", () => {
  const b = bogOnce("ural_4320");
  const json = JSON.stringify(b.unit.bogged);
  assertEqual(JSON.stringify(JSON.parse(json)), json);
  const run = (seed) => {
    const unit = { id: "btr", position: at(0, 0), profileId: "btr80" };
    const env = { ground: "mud", soilAt: floodSoilAt, seed };
    let route = MM.planManeuverRoute(unit, at(1500, 0), "fast", env);
    const trace = [];
    for (let t = 0; t < 80; t++) {
      const s = MM.stepUnitAlongRoute(unit, route, 5, env);
      trace.push([unit.position.mgrs, s.boggingEvent, unit.bogged ? unit.bogged.remainingMin : null]);
      if (s.arrived) break;
      route = s.remainingRoute;
      if (unit.bogged && unit.bogged.active) {
        const restored = JSON.parse(JSON.stringify(unit));
        assertEqual(JSON.stringify(restored.bogged), JSON.stringify(unit.bogged));
      }
    }
    return JSON.stringify(trace);
  };
  assertEqual(run(11), run(11));
  assert(run(11) !== run(12) || run(11) !== run(13), "разные сиды дают разные исходы");
});

suite("Посегментный маршрут и живая погода по ходам");

function mixedEnv(ground) {
  const surfaceAt = (lat, lon) => (xOfOrigin({ lat, lon }) <= 2000 ? "asphalt" : "offroad");
  const soilAt = (lat, lon) => (xOfOrigin({ lat, lon }) <= 2000 ? undefined : FLOOD);
  return { surfaceAt, soilAt, ground };
}

test("смешанный маршрут: 2000 м асфальта + 300 м пойменной грязи, посегментный ETA", () => {
  const unit = { id: "btr", position: at(0, 0), profileId: "btr80", fuelLiters: 300 };
  const env = { ...mixedEnv("mud"), seed: 5 };
  const route = MM.planManeuverRoute(unit, at(2300, 0), "fast", env);
  assert(route.ok);
  assertEqual(route.segments.length, 2, "два однородных участка");
  const [a, m] = route.segments;
  assertEqual(a.surface, "asphalt");
  assertNear(a.distanceM, 2000, 1.5);
  assertEqual(a.boggingRisk, 0);
  assert(m.surface !== "asphalt");
  assertEqual(m.soilClass, "river_floodplain_alluvial");
  assertNear(m.distanceM, 300, 1.5);
  assert(m.boggingRisk > 0, "грязь: риск > 0");
  assert(a.speedMps > m.speedMps * 2, "асфальт быстрее грязи: " + a.speedMps + " vs " + m.speedMps);
  for (const s of route.segments) {
    for (const k of ["from", "to"]) {
      assert(typeof s[k].lat === "number" && typeof s[k].lon === "number" && s[k].utm && MGRS_1M.test(s[k].mgrs), k);
    }
    for (const k of ["distanceM", "surface", "soilClass", "soilFactor", "speedMps", "durationMin", "fuelLiters", "fatigueDelta", "boggingRisk"]) assert(s[k] !== undefined, k);
  }
  const sumDur = route.segments.reduce((acc, s) => acc + s.durationMin, 0);
  assertNear(route.etaMinutes, sumDur, 1e-9, "ETA = сумма durationMin участков");
  assertNear(route.etaSec, route.etaMinutes * 60, 1e-9);
  assertNear(route.fuelLiters, route.segments.reduce((acc, s) => acc + s.fuelLiters, 0), 1e-9);
  assertNear(route.fatigueDelta, route.segments.reduce((acc, s) => acc + s.fatigueDelta, 0), 1e-9);
  // без усреднения: время участка равно его длине / его скорости
  for (const s of route.segments) assertNear(s.durationMin, s.distanceM / s.speedMps / 60, 1e-9);

  // шаг ровно до границы асфальт → грязь
  const dtToBoundary = a.durationMin;
  const s1 = MM.stepUnitAlongRoute(unit, route, dtToBoundary, env);
  assertNear(xOfOrigin(unit.position), 2000, 1.5, "остановка на границе участков");
  assert(s1.boggingEvent !== "bogged", "на асфальте не застревает");
  assertEqual(s1.remainingRoute.segments.length, 1);
  assertEqual(s1.remainingRoute.segments[0].soilClass, "river_floodplain_alluvial");
  assertNear(s1.remainingRoute.segments[0].distanceM, 300, 1.5);
  assert(s1.remainingPoints.length >= 2);

  // переход через границу внутри хода: остаток — хвост грязевого участка
  const u2 = { id: "btr2", position: at(0, 0), profileId: "btr80", fuelLiters: 300 };
  const s2 = MM.stepUnitAlongRoute(u2, route, a.durationMin + m.durationMin * 0.3, { ...env, boggingEnabled: false });
  const x2 = xOfOrigin(u2.position);
  assert(x2 > 2000 && x2 < 2300, "остановился внутри грязевого участка: " + x2);
  assertEqual(s2.remainingRoute.segments.length, 1);
  assertNear(s2.remainingRoute.segments[0].distanceM, 2300 - x2, 1.5, "хвост текущего участка сохранён");
  assertNear(s2.remainingRoute.distanceM, 2300 - x2, 1.5);
  const s3 = MM.stepUnitAlongRoute(u2, s2.remainingRoute, 1000, { ...env, boggingEnabled: false });
  assert(s3.arrived);
  assertNear(xOfOrigin(u2.position), 2300, 1.5);
});

test("застревание возможно только на грязевом участке смешанного маршрута", () => {
  let boggedOnMud = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const unit = { id: "btr", position: at(0, 0), profileId: "btr80" };
    const env = { ...mixedEnv("mud"), seed };
    let route = MM.planManeuverRoute(unit, at(2300, 0), "fast", env);
    for (let t = 0; t < 80; t++) {
      const s = MM.stepUnitAlongRoute(unit, route, 4, env);
      if (s.boggingEvent === "bogged") {
        assert(xOfOrigin(unit.position) >= 2000 - 1.5, "застрял на асфальте: " + xOfOrigin(unit.position));
        boggedOnMud++;
        break;
      }
      if (xOfOrigin(unit.position) < 2000 - 1.5) assert(!unit.bogged || !unit.bogged.active);
      if (s.arrived) break;
      route = s.remainingRoute;
    }
  }
  assert(boggedOnMud > 0, "на грязи застревания случаются");
});

test("многоходовый маршрут (~10 ходов): живая погода каждого хода, без кэшированных коэффициентов", () => {
  const unit = { id: "bmp", position: at(0, 0), profileId: "bmp2", fuelLiters: 500 };
  const dryEnv = { ...mixedEnv("dry") };
  const route0 = MM.planManeuverRoute(unit, at(2300, 0), "fast", dryEnv);
  let route = route0;
  const log = [];
  let turns = 0;
  let prevX = -1;
  while (turns < 40) {
    turns++;
    const env = turns <= 2 ? { ...mixedEnv("dry") } : { ...mixedEnv("mud") };
    const s = MM.stepUnitAlongRoute(unit, route, 0.6, env);
    const x = xOfOrigin(unit.position);
    if (s.boggingEvent !== "recovering" && s.boggingEvent !== "bogged") assert(x > prevX - 1e-6, "продвижение вперёд");
    if (unit.bogged && unit.bogged.active) assertEqual(s.movedDistanceM, 0, "застрявшая техника стоит");
    const onAsphalt = x < 2000 - 2;
    log.push({ turn: turns, moved: s.movedDistanceM, x, onAsphalt, segs: s.remainingRoute.segments.map((g) => ({ surface: g.surface, speed: g.speedMps, bog: g.boggingRisk, ground: g.groundState })) });
    prevX = x;
    if (s.arrived) break;
    route = s.remainingRoute;
  }
  assert(log[log.length - 1].x > 2298, "прибыл");
  assert(turns >= 8 && turns <= 20, "около 10 ходов: " + turns);
  // ранние ходы по асфальту в сухую погоду
  const early = log.filter((r) => r.turn <= 3);
  for (const r of early) assert(r.onAsphalt, "ранний ход на асфальте");
  // после смены погоды на 6-м ходу: грязевые участки медленнее и с риском, асфальт без риска
  const late = log.filter((r) => r.turn >= 3);
  let sawMud = false;
  for (const r of late) {
    for (const g of r.segs) {
      if (g.surface === "asphalt") assertEqual(g.bog, 0, "асфальт безопасен");
      else { sawMud = true; assert(g.bog > 0, "грязь после смены погоды: риск > 0"); assertEqual(g.ground, "mud"); }
    }
  }
  assert(sawMud, "были грязевые участки после смены погоды");
  // скорость на грязи после смены погоды ниже, чем была бы в сухую
  const dryMud = MM.planManeuverRoute({ position: at(2000, 0), profileId: "bmp2" }, at(2300, 0), "fast", mixedEnv("dry"));
  const wetMud = MM.planManeuverRoute({ position: at(2000, 0), profileId: "bmp2" }, at(2300, 0), "fast", mixedEnv("mud"));
  assert(wetMud.segments[0].speedMps < dryMud.segments[0].speedMps, "грязь медленнее после распутицы");
  const dryAsp = route0.segments[0].speedMps;
  const aspLater = MM.planManeuverRoute({ position: at(0, 0), profileId: "bmp2" }, at(2300, 0), "fast", mixedEnv("mud")).segments[0];
  assertEqual(aspLater.boggingRisk, 0);
  assert(aspLater.speedMps > wetMud.segments[0].speedMps * 2, "асфальт остаётся быстрым");
  assert(dryAsp > 0);

  // тот же маршрут, но погода mud с самого начала: результат хода на грязи совпадает с продолжением после сухих ходов
  // (нет утечки сухих коэффициентов)
  const uB = { id: "bmpB", position: at(2050, 0), profileId: "bmp2" };
  const rB = MM.planManeuverRoute(uB, at(2300, 0), "fast", mixedEnv("mud"));
  const sB = MM.stepUnitAlongRoute(uB, rB, 3, { ...mixedEnv("mud") });
  const uC = { id: "bmpC", position: at(2050, 0), profileId: "bmp2" };
  const rC = MM.planManeuverRoute(uC, at(2300, 0), "fast", mixedEnv("dry"));
  const sC = MM.stepUnitAlongRoute(uC, rC, 3, { ...mixedEnv("mud") });
  assertNear(sC.movedDistanceM, sB.movedDistanceM, 1e-6, "ход считается по текущей погоде, а не по погоде планирования");
});


const { passed, failed, results } = (await import("./harness.mjs")).summarize();
for (const x of results) { console.log((x.ok ? "PASS " : "FAIL ") + x.name); if (!x.ok) console.log(x.error.split("\n").slice(0, 5).join("\n")); }
console.log("\n[maneuver_modes] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
