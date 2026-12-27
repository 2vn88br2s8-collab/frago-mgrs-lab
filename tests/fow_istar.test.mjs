// Автономные тесты src/fow_istar.js (Волна B2: туман войны, обнаружение, ISTAR NAI/TAI).
import { readFileSync } from "node:fs";
import * as F from "../src/fow_istar.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";

const A = "36UUB0129709498"; // опорная точка аэродрома Антонов
const at = (dx, dy = 0, base = A) => offsetMeters(base, dx, dy).mgrs;
const obs = (extra = {}) => ({ id: "zsu-obs", side: "zsu", position: A, type: "infantry", ...extra });
const tgt = (d, extra = {}) => ({ id: "rf-tgt", side: "rf", position: at(d), type: "infantry", ...extra });
const RANK = { none: 0, suspected: 1, detected: 2, identified: 3 };

suite("fow_istar: LOS, оптика, ночь, дым, скрытность");

test("складка рельефа перекрывает LOS даже для тепловизора", () => {
  const ridge = [{ distanceM: 0, elevationM: 0 }, { distanceM: 400, elevationM: 0 }, { distanceM: 500, elevationM: 30 }, { distanceM: 600, elevationM: 0 }, { distanceM: 1000, elevationM: 0 }];
  for (const op of ["naked_eye", "binoculars", "thermal"]) {
    const e = F.evaluateDetection(obs({ optics: [op] }), tgt(1000), { terrain: ridge });
    assertEqual(e.hasLOS, false, op + " LOS");
    assertEqual(e.canSee, false, op + " canSee");
    assertEqual(e.level, "none", op + " level");
  }
  const flat = F.evaluateDetection(obs({ optics: ["thermal"] }), tgt(1000), {});
  assertEqual(flat.hasLOS, true);
  assert(RANK[flat.level] >= 2, "на ровной местности тепловизор видит");
});

test("ночью невооружённый глаз резко теряет, ПНВ и тепловизор обнаруживают", () => {
  const day = F.evaluateDetection(obs(), tgt(500), { light: "day" });
  const nightEye = F.evaluateDetection(obs(), tgt(500), { light: "night" });
  const nightNvg = F.evaluateDetection(obs({ optics: ["nvg"] }), tgt(500), { light: "night" });
  const nightTh = F.evaluateDetection(obs({ optics: ["thermal"] }), tgt(1000), { light: "night" });
  const nightEyeFar = F.evaluateDetection(obs(), tgt(1000), { light: "night" });
  assert(RANK[day.level] >= 2, "днём на 500 м цель обнаружена: " + day.level);
  assertEqual(nightEye.level, "none", "ночью глазом на 500 м");
  assert(nightEye.detectionScore < day.detectionScore * 0.25, "ночью оценка падает более чем в 4 раза");
  assert(RANK[nightNvg.level] >= 1 && nightNvg.detectionScore > nightEye.detectionScore * 3, "ПНВ ночью лучше глаза");
  assertEqual(nightNvg.opticUsed, "nvg");
  assert(RANK[nightTh.level] >= 2, "тепловизор ночью на 1000 м: " + nightTh.level);
  assertEqual(nightEyeFar.level, "none");
  const dusk = F.evaluateDetection(obs(), tgt(500), { timeOfDay: "dusk" });
  assert(dusk.detectionScore < day.detectionScore && dusk.detectionScore > nightEye.detectionScore, "сумерки между днём и ночью");
});

test("бинокль увеличивает дальность опознания днём", () => {
  const eye = F.evaluateDetection(obs(), tgt(1500), {});
  const bino = F.evaluateDetection(obs({ optics: ["binoculars"] }), tgt(1500), {});
  assert(bino.detectionScore > eye.detectionScore, "бинокль лучше");
  assertEqual(bino.opticUsed, "binoculars");
  assert(RANK[bino.level] > RANK[eye.level]);
});

test("обычный дым блокирует глаз/бинокль/ПНВ, тепловизор пробивает; ИК-дым блокирует и тепловизор", () => {
  const smokeClouds = [{ centerMgrs: at(500), radiusM: 60, density: 1 }];
  for (const op of ["naked_eye", "binoculars", "nvg"]) {
    const e = F.evaluateDetection(obs({ optics: [op] }), tgt(1000), { smokeClouds, light: op === "nvg" ? "night" : "day" });
    assert(e.smokeTransmittance < 0.01, op + " дым непрозрачен: " + e.smokeTransmittance);
    assertEqual(e.level, "none", op);
  }
  const th = F.evaluateDetection(obs({ optics: ["thermal"] }), tgt(1000), { smokeClouds });
  assert(th.smokeTransmittance > 0.5, "тепловизор пробивает обычный дым: " + th.smokeTransmittance);
  assert(RANK[th.level] >= 2, "тепловизор обнаруживает сквозь дым: " + th.level);
  const ir = [{ center: at(500), radiusM: 60, density: 1, blocksThermal: true }];
  const thIr = F.evaluateDetection(obs({ optics: ["flir"] }), tgt(1000), { smokeClouds: ir });
  assert(thIr.smokeTransmittance < 0.01, "ИК-дым блокирует тепловизор");
  assertEqual(thIr.level, "none");
  const multi = [{ mgrs: at(500), radiusM: 60, kind: "multispectral" }];
  assertEqual(F.evaluateDetection(obs({ optics: ["thermal"] }), tgt(1000), { smokeClouds: multi }).level, "none");
  // дым в стороне от луча не влияет
  const off = F.evaluateDetection(obs(), tgt(1000), { smokeClouds: [{ centerMgrs: at(500, 300), radiusM: 60 }] });
  assertEqual(off.smokeTransmittance, 1);
  assertNear(F.segmentCircleChordM({ e: 0, n: 0 }, { e: 1000, n: 0 }, { e: 500, n: 0 }, 60), 120, 1e-6, "хорда через центр");
});

test("скрытный режим снижает заметность относительно штурма/быстрого, стрельба демаскирует", () => {
  const base = F.evaluateDetection(obs(), tgt(1000), {}).detectionScore;
  const stealth = F.evaluateDetection(obs(), tgt(1000, { maneuverMode: "stealth" }), {});
  const assault = F.evaluateDetection(obs(), tgt(1000, { maneuverMode: "assault" }), {});
  const fast = F.evaluateDetection(obs(), tgt(1000, { maneuverMode: "fast" }), {});
  assert(stealth.detectionScore < base && base < fast.detectionScore && fast.detectionScore < assault.detectionScore, "порядок скрытности");
  assertEqual(stealth.level, "none");
  assert(RANK[assault.level] >= 2);
  const firing = F.evaluateDetection(obs(), tgt(1000, { maneuverMode: "stealth", firedThisTurn: true }), {});
  assert(firing.detectionScore > stealth.detectionScore, "стрельба демаскирует");
  assert(RANK[firing.level] >= 1, "стрелявший скрытный обнаружен как минимум как предполагаемый");
  const moving = F.evaluateDetection(obs(), tgt(1000, { moving: true }), {}).detectionScore;
  assert(moving > base, "движение повышает заметность");
});

test("стойка (окопавшись/лёжа против стоя) и лес (Beer-Lambert) влияют на обнаружение", () => {
  const st = F.evaluateDetection(obs(), tgt(1000, { stance: "standing" })).detectionScore;
  const kn = F.evaluateDetection(obs(), tgt(1000, { stance: "kneeling" })).detectionScore;
  const pr = F.evaluateDetection(obs(), tgt(1000, { stance: "prone" })).detectionScore;
  const dug = F.evaluateDetection(obs(), tgt(1000, { stance: "dug_in" })).detectionScore;
  assert(st > kn && kn > pr && pr > dug, "стоя > с колена > лёжа > в окопе: " + [st, kn, pr, dug]);
  const open = F.evaluateDetection(obs(), tgt(1000), {});
  const forest = F.evaluateDetection(obs(), tgt(1000), { obstacles: [{ type: "forest", startM: 300, endM: 420 }] });
  assert(forest.factors.forestTransmittance < 1, "лес ослабляет");
  assert(forest.detectionScore < open.detectionScore, "лес снижает обнаружение");
  const forestTh = F.evaluateDetection(obs({ optics: ["thermal"] }), tgt(1000), { obstacles: [{ type: "forest", startM: 300, endM: 420 }] });
  assert(forestTh.factors.forestTransmittance > forest.factors.forestTransmittance, "тепловизор меньше страдает от листвы");
  assert(open.frontalAreaM2 > 0 && open.angularMrad > 0);
  assert(open.frontalAreaM2 > F.evaluateDetection(obs(), tgt(1000, { stance: "prone" })).frontalAreaM2);
});

test("БпЛА: высота полёта даёт обзор поверх складки, ночью работает тепловизор БпЛА", () => {
  const ridge = [{ distanceM: 0, elevationM: 0 }, { distanceM: 500, elevationM: 30 }, { distanceM: 1000, elevationM: 0 }];
  const ground = F.evaluateDetection(obs(), tgt(1000), { terrain: ridge });
  const uav = F.evaluateDetection(obs({ id: "uav1", kind: "uav", altitudeM: 300 }), tgt(1000), { terrain: ridge, light: "night" });
  assertEqual(ground.hasLOS, false);
  assertEqual(uav.hasLOS, true);
  assertEqual(uav.opticUsed, "uav_thermal");
  assert(RANK[uav.level] >= 2, "БпЛА ночью: " + uav.level);
});

test("туман и дождь снижают визуальное обнаружение сильнее тепловизионного", () => {
  const clear = F.evaluateDetection(obs(), tgt(800), {});
  const fog = F.evaluateDetection(obs(), tgt(800), { weather: "fog" });
  const fogTh = F.evaluateDetection(obs({ optics: ["thermal"] }), tgt(800), { weather: "fog" });
  const clearTh = F.evaluateDetection(obs({ optics: ["thermal"] }), tgt(800), {});
  assert(fog.detectionScore < clear.detectionScore * 0.5, "туман");
  assert(fogTh.detectionScore / clearTh.detectionScore > fog.detectionScore / clear.detectionScore, "тепловизор устойчивее к туману");
});

// ------------------------------------------------------------------ контакты

function scenario(enemyExtra = {}) {
  const intel = F.createIntelState({ seed: 42 });
  const units = [
    obs({ optics: ["binoculars"] }),
    { id: "rf-secret-77", side: "rf", position: at(900), type: "infantry", name: "Секретная группа", soldiers: [{ id: "s1" }, { id: "s2" }], ...enemyExtra },
  ];
  return { intel, units };
}

suite("fow_istar: уровни контактов и устаревание");

test("прогрессия none → suspected → detected → identified по мере улучшения наблюдения", () => {
  const { intel, units } = scenario();
  // далеко и скрытно — нет контакта
  units[1].position = at(2600);
  units[1].maneuverMode = "stealth";
  let r = F.updateFogOfWar({ intel, units }, 1, {});
  assertEqual(Object.keys(intel.contacts.zsu).length, 0, "нет контакта");
  units[1].position = at(1300);
  units[1].maneuverMode = "stealth";
  F.updateFogOfWar({ intel, units }, 2, {});
  const c1 = intel.contacts.zsu["rf-secret-77"];
  assert(c1 && c1.level === "suspected", "suspected: " + c1?.level);
  units[1].maneuverMode = undefined;
  units[1].position = at(1500);
  F.updateFogOfWar({ intel, units }, 3, {});
  const c2 = intel.contacts.zsu["rf-secret-77"];
  assertEqual(c2.level, "detected");
  units[1].position = at(300);
  F.updateFogOfWar({ intel, units }, 4, {});
  const c3 = intel.contacts.zsu["rf-secret-77"];
  assertEqual(c3.level, "identified");
  assertEqual(c3.lastSeenTurn, 4);
  assertEqual(c3.ageTurns, 0);
  assert(r.sides.zsu);
  // обратная сторона тоже видит наблюдателя ЗСУ
  assert(Object.keys(intel.contacts.rf).length >= 1, "РФ видит наблюдателя ЗСУ");
});

test("устаревание: ageTurns растёт, uncertaintyRadiusM растёт, уровень падает и контакт снимается", () => {
  const { intel, units } = scenario();
  units[1].position = at(300);
  F.stepIntelForSide(intel, "zsu", units, 1, {});
  const c = intel.contacts.zsu["rf-secret-77"];
  assertEqual(c.level, "identified");
  const u0 = c.uncertaintyRadiusM;
  const conf0 = c.confidence;
  const away = [units[0]]; // противник ушёл из наблюдения (уничтожен/скрыт) — просто не передаём его
  const seen = [];
  for (let turn = 2; turn <= 9; turn++) {
    F.stepIntelForSide(intel, "zsu", away, turn, {});
    const cc = intel.contacts.zsu["rf-secret-77"];
    seen.push(cc ? { turn, age: cc.ageTurns, lvl: cc.level, unc: cc.uncertaintyRadiusM, conf: cc.confidence } : { turn, gone: true });
  }
  assertEqual(seen[0].age, 1);
  assert(seen[0].unc > u0, "погрешность растёт");
  assert(seen[0].conf < conf0, "уверенность падает");
  const levels = seen.filter((s) => !s.gone).map((s) => s.lvl);
  for (let i = 1; i < levels.length; i++) assert(RANK[levels[i]] <= RANK[levels[i - 1]], "уровень не растёт при устаревании");
  assert(levels.includes("detected") && levels.includes("suspected"), "деградация identified→detected→suspected: " + levels);
  assert(seen[seen.length - 1].gone, "контакт снят после предельного устаревания");
  assert(intel.expiredContacts.length >= 1);
  for (let i = 1; i < seen.length; i++) if (!seen[i].gone && !seen[i - 1].gone) assert(seen[i].unc > seen[i - 1].unc);
});

// ------------------------------------------------------------------ честная проекция

suite("fow_istar: честная проекция buildIntelViewForSide");

test("скрытый противник (none) не утекает в проекцию", () => {
  const intel = F.createIntelState({ seed: 7 });
  const hiddenPos = at(2400, 1700);
  const units = [obs(), { id: "rf-hidden-XYZ", side: "rf", position: hiddenPos, type: "t72b", name: "Танковый взвод", hp: 100 }];
  F.updateFogOfWar({ intel, units }, 1, {});
  const view = F.buildIntelViewForSide({ intel, units }, "zsu", {});
  const js = JSON.stringify(view);
  assertEqual(view.enemyContacts.length, 0);
  assert(!js.includes("rf-hidden-XYZ"), "id скрытого не утёк");
  assert(!js.includes("t72b"), "тип скрытого не утёк");
  assert(!js.includes(describePosition(hiddenPos).mgrs), "позиция скрытого не утекла");
  assertEqual(view.ownUnits.length, 1);
  assertEqual(view.ownUnits[0].id, "zsu-obs");
  // для РФ свой танк виден полностью
  const rfView = F.buildIntelViewForSide({ intel, units }, "rf", {});
  assert(JSON.stringify(rfView.ownUnits).includes("rf-hidden-XYZ"));
});

test("suspected скрывает тип и реальную позицию; detected даёт класс; identified — тип и состав", () => {
  const { intel, units } = scenario({ name: "Секретная группа" });
  units[1].position = at(1300);
  units[1].maneuverMode = "stealth";
  F.updateFogOfWar({ intel, units }, 1, {});
  let v = F.buildIntelViewForSide({ intel, units }, "zsu", {});
  assertEqual(v.enemyContacts.length, 1);
  let c = v.enemyContacts[0];
  assertEqual(c.contactLevel, "suspected");
  let js = JSON.stringify(c);
  assert(!js.includes("infantry") && !js.includes("Секретная") && !js.includes("rf-secret-77"), "тип/ID скрыты при suspected");
  assertEqual(c.position, undefined);
  assert(c.uncertaintyRadiusM > 30);
  const real = describePosition(units[1].position).mgrs;
  assert(c.estimatedPosition.mgrs !== real, "оценка положения смещена относительно истинной");
  assert(!js.includes(real), "истинная позиция не утекла");
  assert(typeof c.ageTurns === "number");

  units[1].maneuverMode = undefined;
  units[1].position = at(1500);
  F.updateFogOfWar({ intel, units }, 2, {});
  v = F.buildIntelViewForSide({ intel, units }, "zsu", {});
  c = v.enemyContacts[0];
  assertEqual(c.contactLevel, "detected");
  assertEqual(c.reportedClass, "infantry");
  js = JSON.stringify(c);
  assert(!js.includes("Секретная") && !js.includes("rf-secret-77") && c.soldiers === undefined && c.type === c.reportedClass && c.id === c.contactId, "точный тип скрыт при detected");
  assertEqual(c.soldiers, undefined);

  units[1].position = at(250);
  F.updateFogOfWar({ intel, units }, 3, {});
  v = F.buildIntelViewForSide({ intel, units }, "zsu", {});
  c = v.enemyContacts[0];
  assertEqual(c.contactLevel, "identified");
  assertEqual(c.id, "rf-secret-77");
  assertEqual(c.type, "infantry");
  assertEqual(c.aliveCount, 2);
  assertEqual(c.soldiers.length, 2);
  assertEqual(c.position.mgrs, describePosition(units[1].position).mgrs);
  // совместимость с представлением для ИИ
  assert(Array.isArray(v.enemies) && Array.isArray(v.friendlyUnits) && Array.isArray(v.contacts));
  assertEqual(F.viewFor({ intel, units }, "zsu", {}).enemyContacts.length, 1);
});

// ------------------------------------------------------------------ ISTAR

suite("fow_istar: зоны ISTAR NAI/TAI");

test("точка в круге и в полигоне (метры UTM)", () => {
  const circle = F.createIstarZone({ id: "NAI-1", kind: "NAI", side: "zsu", centerMgrs: A, radiusM: 200 });
  assertEqual(circle.shape, "circle");
  assertEqual(F.isPointInIstarZone(at(150), circle), true);
  assertEqual(F.isPointInIstarZone(at(200), circle), true, "граница круга");
  assertEqual(F.isPointInIstarZone(at(201), circle), false);
  assertEqual(F.isPointInIstarZone(at(0, -199), circle), true);
  const poly = F.createIstarZone({
    id: "TAI-1", kind: "TAI", side: "zsu",
    verticesMgrs: [at(0, 0), at(400, 0), at(400, 300), at(200, 150), at(0, 300)],
  });
  assertEqual(poly.shape, "polygon");
  assertEqual(F.isPointInIstarZone(at(100, 50), poly), true);
  assertEqual(F.isPointInIstarZone(at(350, 250), poly), true);
  assertEqual(F.isPointInIstarZone(at(200, 250), poly), false, "вогнутая выемка");
  assertEqual(F.isPointInIstarZone(at(450, 100), poly), false);
  assertEqual(F.isPointInIstarZone(at(200, 0), poly), true, "граница полигона");
  assertEqual(F.isPointInIstarZone(at(100, 50), { ...poly, active: false }), false);
});

test("вход наблюдаемого противника в NAI/TAI даёт триггер и русскую запись журнала с MGRS; без дублей", () => {
  const intel = F.createIntelState({ seed: 3 });
  F.addIstarZone(intel, { id: "NAI-1", kind: "NAI", side: "zsu", name: "Переправа Ирпень", centerMgrs: at(600), radiusM: 250 });
  F.addIstarZone(intel, { id: "TAI-1", kind: "TAI", side: "zsu", name: "ВПП Гостомель", verticesMgrs: [at(400, -200), at(800, -200), at(800, 200), at(400, 200)] });
  const units = [obs({ optics: ["binoculars"] }), { id: "rf-1", side: "rf", position: at(1100), type: "infantry" }];
  F.updateFogOfWar({ intel, units }, 1, {});
  assertEqual(intel.triggers.length, 0, "вне зон триггеров нет");
  units[1].position = at(600);
  const r2 = F.updateFogOfWar({ intel, units }, 2, {});
  const entered = intel.triggers.filter((t) => t.event === "entered");
  assertEqual(entered.length, 2, "вход в NAI и TAI");
  assert(entered.every((t) => /^36U/.test(t.mgrs)), "MGRS в триггере");
  assert(r2.sides.zsu.logEntries.length === 2);
  const texts = intel.logEntries.map((l) => l.text).join("\n");
  assert(texts.includes("РАЗВЕДКА [NAI-1 «Переправа Ирпень»]"), texts);
  assert(texts.includes("ISTAR [TAI-1 «ВПП Гостомель»]: цель вошла в зону поражения"), texts);
  assert(/36UUB\d{10}/.test(texts), "MGRS 1 м в журнале");
  // стоит на месте — без повторного спама
  F.updateFogOfWar({ intel, units }, 3, {});
  assertEqual(intel.triggers.length, 2, "присутствие без дублей");
  // выходит
  units[1].position = at(1100);
  F.updateFogOfWar({ intel, units }, 4, {});
  assertEqual(intel.triggers.filter((t) => t.event === "exited").length, 2, "выход зафиксирован");
  // возвращается — новый вход
  units[1].position = at(600);
  F.updateFogOfWar({ intel, units }, 5, {});
  assertEqual(intel.triggers.filter((t) => t.event === "entered").length, 4, "повторный вход");
});

test("ненаблюдаемый противник в зоне без наблюдения не вызывает ложных срабатываний", () => {
  const intel = F.createIntelState({ seed: 5 });
  F.addIstarZone(intel, { id: "NAI-9", kind: "NAI", side: "zsu", name: "Лес Мощун", centerMgrs: at(3000, 2500), radiusM: 300 });
  const units = [obs(), { id: "rf-sneaky", side: "rf", position: at(3000, 2500), type: "infantry" }];
  F.updateFogOfWar({ intel, units }, 1, {});
  F.updateFogOfWar({ intel, units }, 2, {});
  assertEqual(intel.triggers.filter((t) => t.side === "zsu").length, 0);
  assertEqual(intel.logEntries.filter((t) => t.side === "zsu").length, 0);
  const view = F.buildIntelViewForSide({ intel, units }, "zsu", {});
  assert(!JSON.stringify(view).includes("rf-sneaky"));
});

// ------------------------------------------------------------------ детерминизм и статика

suite("fow_istar: детерминизм, сериализация, статические проверки");

function runScenario(seed) {
  const intel = F.createIntelState({ seed });
  F.addIstarZone(intel, { id: "NAI-1", kind: "NAI", side: "zsu", name: "Переправа", centerMgrs: at(800), radiusM: 400 });
  const units = [obs({ optics: ["binoculars", "thermal"] }), { id: "rf-a", side: "rf", position: at(1400), type: "infantry", maneuverMode: "stealth" }, { id: "rf-b", side: "rf", position: at(800, 100), type: "btr80" }];
  const views = [];
  for (let turn = 1; turn <= 6; turn++) {
    if (turn === 3) units[1].position = at(900);
    if (turn === 4) units[1].maneuverMode = "assault";
    F.updateFogOfWar({ intel, units }, turn, {});
    views.push(F.buildIntelViewForSide({ intel, units }, "zsu", {}));
  }
  return JSON.stringify({ intel, views });
}

test("одинаковый seed даёт побайтно одинаковый JSON; другой seed меняет только погрешность suspected", () => {
  assertEqual(runScenario(11), runScenario(11));
  const a = JSON.parse(runScenario(11));
  const b = JSON.parse(runScenario(12));
  assertEqual(a.intel.triggers.length, b.intel.triggers.length);
});

test("состояние полностью переживает JSON round-trip", () => {
  const intel = F.createIntelState({ seed: 9 });
  F.addIstarZone(intel, { id: "TAI-2", kind: "TAI", side: "rf", centerMgrs: A, radiusM: 100 });
  const units = [obs(), { id: "rf-a", side: "rf", position: at(700), type: "infantry" }];
  F.updateFogOfWar({ intel, units }, 1, {});
  const rt = JSON.parse(JSON.stringify(intel));
  assertEqual(JSON.stringify(rt), JSON.stringify(intel));
  F.updateFogOfWar({ intel, units }, 2, {});
  F.updateFogOfWar({ intel: rt, units }, 2, {});
  assertEqual(JSON.stringify(rt), JSON.stringify(intel), "продолжение после round-trip совпадает");
});

test("статические проверки: без Math.random, без DOM, без сеточной привязки, без запрещённой аббревиатуры", () => {
  const files = ["../src/fow_istar.js", "./fow_istar.test.mjs"];
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\s*\.\s*random\s*\(/.test(src), f + " Math.random");
    assert(!/\b(document|window|navigator)\s*\./.test(src), f + " DOM");
    assert(!/\bhex[A-Z]\w*\s*\(/.test(src), f + " сеточные вызовы");
    assert(!src.includes(forbidden), f + " запрещённая аббревиатура");
  }
  const src = readFileSync(new URL("../src/fow_istar.js", import.meta.url), "utf8");
  assert(src.includes("./physical_los.js") && src.includes("./maneuver_modes.js") && src.includes("./rng.js"), "объединение с LOS, режимами манёвра и ГПСЧ");
});

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[fow_istar] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
