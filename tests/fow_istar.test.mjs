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

suite("fow_istar: РЛС GMTI, ошибка дальности без ЛД, высота установки");

test("справочник: наземные РЛС разведки движения Фара-ВР, Кредо-М1, GO12", () => {
  const cat = JSON.parse(readFileSync(new URL("../data/comms_ew_radar_uav.json", import.meta.url), "utf8"));
  assert(Array.isArray(cat.gmti_radars), "раздел gmti_radars");
  const by = Object.fromEntries(F.listGmtiRadars().map((r) => [r.id, r]));
  const fara = by.fara_vr; const kredo = by.kredo_m1; const go = by.go12_radar;
  assert(fara && kredo && go, "три РЛС в справочнике");
  assertEqual(fara.infantryRangeM, 4000); assertEqual(fara.tankRangeM, 8000); assertEqual(fara.truckRangeM, 10000);
  assertEqual(fara.weightKg, 12); assertEqual(fara.band, "J"); assertEqual(fara.side, "rf");
  assertEqual(kredo.infantryRangeM, 7500); assertEqual(kredo.tankRangeM, 16000); assertEqual(kredo.truckRangeM, 32000);
  assertEqual(kredo.burstRangeM, 5000); assertEqual(kredo.band, "J");
  assertEqual(go.infantryRangeM, 10000); assertEqual(go.vehicleRangeM, 26000); assertEqual(go.azimuthDeg, 360);
  assertEqual(go.weightKg, 30); assertEqual(go.band, "Ku"); assertEqual(go.side, "zsu");
  for (const r of [fara, kredo, go]) {
    assertEqual(r.emitsWhenActive, true, r.id + " излучает при включении");
    assertEqual(r.activeByDefault, false);
    assert(r.frequencyBandsMHz[0][0] >= 10000, r.id + " СВЧ-диапазон");
  }
  assertEqual(F.resolveGmtiRadar("Кредо-М1").id, "kredo_m1");
});

test("РЛС GMTI: выключенная ничего не обнаруживает и не излучает; включённая видит движущиеся цели ночью, в туман, дождь и дым", () => {
  const inf = (d, e = {}) => ({ id: "rf-inf", side: "rf", position: at(d), type: "infantry", moving: true, ...e });
  const off = F.evaluateGmtiRadarDetection({ radarId: "fara_vr", position: A, active: false }, inf(1500), {});
  assertEqual(off.detected, false); assertEqual(off.emitting, false); assertEqual(off.reason, "radar_inactive");
  const dflt = F.evaluateGmtiRadarDetection({ radarId: "fara_vr", position: A }, inf(1500), {});
  assertEqual(dflt.active, false, "по умолчанию выключена"); assertEqual(dflt.detected, false);
  const smokeClouds = [{ centerMgrs: at(1500), radiusM: 120, density: 1, multispectral: true }];
  const envs = [{}, { light: "night" }, { weather: "fog" }, { weather: "туман", light: "night" }, { weather: "rain" },
    { weather: "storm", smokeClouds }, { weather: "snow", light: "night", smokeClouds }];
  for (const id of ["fara_vr", "kredo_m1", "go12_radar"]) {
    for (const env of envs) {
      const g = F.evaluateGmtiRadarDetection({ radarId: id, position: A, active: true }, inf(3000), env);
      assert(g.detected, id + " видит движущуюся пехоту на 3000 м при " + JSON.stringify(env) + ": " + g.reasonRu);
      assertEqual(g.emitting, true);
      assert(g.weatherFactor >= 0.95, "почти без погодного штрафа");
      assert(/[А-Яа-я]/.test(g.reasonRu), "причина по-русски");
    }
  }
  const veh = F.evaluateGmtiRadarDetection({ radarId: "go12_radar", position: A, active: true, mountType: "tower" }, { id: "v", position: at(20000), type: "truck", moving: true }, { light: "night", weather: "fog" });
  assert(veh.detected, "GO12 видит движущийся грузовик на 20 км: " + veh.reasonRu);
  const tank = F.evaluateGmtiRadarDetection({ radarId: "kredo_m1", position: A, active: true, mountType: "upper_floor" }, { id: "k", position: at(14000), type: "tank", speedMps: 5 }, {});
  assert(tank.detected, "Кредо-М1 видит танк на 14 км");
  const farInf = F.evaluateGmtiRadarDetection({ radarId: "fara_vr", position: A, active: true }, inf(5000), {});
  assertEqual(farInf.detected, false, "Фара-ВР: пехота дальше 4 км");
  // интеграция в общий конвейер обнаружения
  const fog = { weather: "fog", light: "night" };
  const plain = F.evaluateDetection(obs({ optics: ["binoculars"] }), inf(2500), fog);
  const withRadar = F.evaluateDetection(obs({ optics: ["binoculars"], gmtiRadar: { radarId: "fara_vr", active: true } }), inf(2500), fog);
  const withOff = F.evaluateDetection(obs({ optics: ["binoculars"], gmtiRadar: { radarId: "fara_vr", active: false } }), inf(2500), fog);
  assertEqual(plain.level, "none");
  assert(RANK[withRadar.level] >= 2 && withRadar.detectedBy === "gmti_radar", "наблюдатель с включённой РЛС обнаруживает");
  assertEqual(withOff.level, "none");
});

test("РЛС GMTI: складка рельефа перекрывает LOS; неподвижные и окопанные цели почти не выделяются", () => {
  const ridge = [{ distanceM: 0, elevationM: 0 }, { distanceM: 400, elevationM: 0 }, { distanceM: 500, elevationM: 30 }, { distanceM: 600, elevationM: 0 }, { distanceM: 1000, elevationM: 0 }];
  const radar = { radarId: "fara_vr", position: A, active: true };
  const blocked = F.evaluateGmtiRadarDetection(radar, tgt(1000, { moving: true }), { terrain: ridge });
  assertEqual(blocked.hasLOS, false); assertEqual(blocked.detected, false); assertEqual(blocked.reason, "terrain_blocked");
  const moving = F.evaluateGmtiRadarDetection(radar, tgt(1000, { moving: true }), {});
  const still = F.evaluateGmtiRadarDetection(radar, tgt(1000, { moving: false }), {});
  const dug = F.evaluateGmtiRadarDetection(radar, tgt(1000, { moving: false, dugIn: true }), {});
  const stillVeh = F.evaluateGmtiRadarDetection(radar, tgt(2000, { type: "btr", moving: false }), {});
  assert(moving.detected, "движущаяся цель обнаружена");
  assertEqual(still.detected, false, "стоящая пехота");
  assertEqual(dug.detected, false, "окопавшаяся пехота");
  assertEqual(stillVeh.detected, false, "стоящая техника");
  assert(still.probability < moving.probability * 0.15, "резкое падение вероятности для неподвижной цели");
  assert(dug.probability <= still.probability, "окопавшаяся — не лучше стоящей");
  assert(still.effectiveRangeM < moving.effectiveRangeM * 0.35, "эффективная дальность по неподвижным резко меньше");
});

test("ошибка дальности без лазерного дальномера: ЛД — точно; оптика ~10 % < тепловизор ~20 % < простой ИК ~50 %", () => {
  for (const flag of [{ hasLaserRangefinder: true }, { lrf: true }]) {
    const e = F.estimateObservedRange(1800, { sensorType: "thermal", seed: 5, ...flag });
    assertEqual(e.rangeErrorPct, 0); assertEqual(e.estimatedRangeM, 1800); assertEqual(e.hasLaserRangefinder, true);
  }
  const mean = {};
  for (const s of ["optics", "thermal", "ir_simple"]) {
    let sum = 0; const n = 300;
    for (let i = 0; i < n; i++) {
      const e = F.estimateObservedRange(2000, { sensorType: s, seed: i, observerId: "o", targetId: "t", turn: 3 });
      const again = F.estimateObservedRange(2000, { sensorType: s, seed: i, observerId: "o", targetId: "t", turn: 3 });
      assertEqual(e.estimatedRangeM, again.estimatedRangeM, "детерминизм");
      assertNear(Math.abs(e.estimatedRangeM - 2000) / 2000 * 100, Math.abs(e.rangeErrorPct), 0.1, "процент согласован");
      sum += Math.abs(e.rangeErrorPct);
    }
    mean[s] = sum / n;
  }
  assert(mean.optics > 6 && mean.optics < 14, "оптика около 10 %: " + mean.optics);
  assert(mean.thermal > 14 && mean.thermal < 26, "тепловизор около 20 %: " + mean.thermal);
  assert(mean.ir_simple > 35 && mean.ir_simple < 65, "простой ИК около 50 %: " + mean.ir_simple);
  assert(mean.optics < mean.thermal && mean.thermal < mean.ir_simple, "порядок ошибок");
  const seeds = new Set();
  for (let i = 0; i < 20; i++) seeds.add(F.estimateObservedRange(2000, { sensorType: "optics", seed: i }).estimatedRangeM);
  assert(seeds.size > 10, "разные seed дают разные оценки");
  // интеграция в результат наблюдения, distanceM не меняется
  const o = F.evaluateDetection(obs({ optics: ["binoculars"] }), tgt(800), { seed: 4 });
  assertEqual(o.distanceM, 800);
  assertEqual(o.hasLaserRangefinder, false);
  assertEqual(o.rangeSensorType, "optics");
  assert(typeof o.estimatedRangeM === "number" && o.estimatedRangeM !== 800 && Math.abs(o.rangeErrorPct) > 0);
  const l = F.evaluateDetection(obs({ optics: ["binoculars"], hasLaserRangefinder: true }), tgt(800), { seed: 4 });
  assertEqual(l.estimatedRangeM, 800); assertEqual(l.rangeErrorPct, 0); assertEqual(l.distanceM, 800);
  const th = F.evaluateDetection(obs({ optics: ["thermal"], nakedEye: false }), tgt(800), { seed: 4, light: "night" });
  assertEqual(th.rangeSensorType, "thermal");
  const nv = F.evaluateDetection(obs({ optics: ["nvg"], nakedEye: false }), tgt(300), { seed: 4, light: "night" });
  assertEqual(nv.rangeSensorType, "ir_simple");
});

test("высота установки НП/РЛС: верхний этаж, мачта и вышка видят поверх складки и дальше радиогоризонта, окоп — нет", () => {
  assertEqual(F.SENSOR_MOUNT_HEIGHTS_M.trench, 1.0);
  assertEqual(F.SENSOR_MOUNT_HEIGHTS_M.standing, 1.7);
  assertEqual(F.resolveObserverHeightM({ mountType: "mast" }), 15);
  assertEqual(F.resolveObserverHeightM({ mountType: "tower" }), 20);
  assertEqual(F.resolveObserverHeightM({ mountType: "upper_floor" }), 10);
  assertEqual(F.resolveObserverHeightM({ mountType: "tower", observerHeightM: 3 }), 3, "явная высота важнее пресета");
  const fold = [{ distanceM: 0, elevationM: 0 }, { distanceM: 450, elevationM: 0 }, { distanceM: 500, elevationM: 4 }, { distanceM: 550, elevationM: 0 }, { distanceM: 1000, elevationM: 0 }];
  for (const m of ["trench", "standing"]) {
    const o = F.evaluateDetection(obs({ mountType: m }), tgt(1000), { terrain: fold });
    assertEqual(o.hasLOS, false, m + " закрыт складкой");
    const g = F.evaluateGmtiRadarDetection({ radarId: "fara_vr", position: A, active: true, mountType: m }, tgt(1000, { moving: true }), { terrain: fold });
    assertEqual(g.hasLOS, false, "РЛС " + m);
  }
  for (const m of ["upper_floor", "mast", "tower"]) {
    const o = F.evaluateDetection(obs({ mountType: m }), tgt(1000), { terrain: fold });
    assertEqual(o.hasLOS, true, m + " видит поверх складки");
    assert(RANK[o.level] >= 1, m + " обнаруживает");
    const g = F.evaluateGmtiRadarDetection({ radarId: "fara_vr", position: A, active: true, mountType: m }, tgt(1000, { moving: true }), { terrain: fold });
    assertEqual(g.hasLOS, true, "РЛС на " + m);
    assert(g.detected, "РЛС на " + m + " обнаруживает");
  }
  const low = F.evaluateDetection(obs({ mountType: "tower", observerHeightM: 1.0 }), tgt(1000), { terrain: fold });
  assertEqual(low.hasLOS, false, "observerHeightM перекрывает mountType");
  assertNear(F.radioHorizonKm(1.0, 1.7), 3.57 * (1 + Math.sqrt(1.7)), 1e-9);
  assert(F.radioHorizonKm(15, 1.7) > F.radioHorizonKm(1.0, 1.7) * 2, "мачта расширяет радиогоризонт");
  // цель за радиогоризонтом низкой РЛС, но в пределах РЛС на мачте
  const d = 8500;
  const gTrench = F.evaluateGmtiRadarDetection({ radarId: "go12_radar", position: A, active: true, mountType: "trench" }, { id: "v", position: at(d), type: "infantry", moving: true }, {});
  const gMast = F.evaluateGmtiRadarDetection({ radarId: "go12_radar", position: A, active: true, mountType: "mast" }, { id: "v", position: at(d), type: "infantry", moving: true }, {});
  assertEqual(gTrench.detected, false); assertEqual(gTrench.reason, "beyond_radio_horizon");
  assert(gMast.detected, "GO12 на мачте достаёт за горизонт окопа: " + gMast.reasonRu);
});

suite("fow_istar: FOV и зум БпЛА, фон сверху, горизонт по диапазонам, тепловой контраст, 3-точечный рельеф");

test("узкое поле зрения кратной оптики; БпЛА: широкий поиск — до «обнаружен», узкий зум — «опознан»", () => {
  const fovEye = F.opticFieldOfViewDeg("naked_eye");
  assertEqual(fovEye, 120);
  for (const o of ["binoculars", "thermal", "uav_eo", "uav_thermal"]) assert(F.opticFieldOfViewDeg(o) < fovEye * 0.5, o + " заметно уже глаза");
  assert(F.opticFieldOfViewDeg("binoculars") < F.opticFieldOfViewDeg("thermal"), "7× уже 4×");
  assert(F.opticFieldOfViewDeg(10) < F.opticFieldOfViewDeg(7));
  assert(F.opticFieldOfViewDeg("uav_eo", "wide_search") > F.opticFieldOfViewDeg("uav_eo"));
  assert(F.opticFieldOfViewDeg("uav_eo", "narrow_zoom") < F.opticFieldOfViewDeg("uav_eo"));
  const uav = (e = {}) => ({ id: "uav1", kind: "uav", altitudeM: 200, position: A, facingDeg: 90, ...e });
  const offAxis = (off, d = 300) => ({ id: "rf-tgt", side: "rf", position: at(d * Math.cos(off * Math.PI / 180), d * Math.sin(off * Math.PI / 180)), type: "infantry" });
  const straight = F.evaluateDetection(uav(), offAxis(0), {});
  assertEqual(straight.level, "identified");
  const wide = F.evaluateDetection(uav({ uavZoomMode: "wide_search" }), offAxis(0), {});
  assertEqual(wide.level, "detected", "широкий поиск ограничивает уровень обнаружением");
  assertEqual(wide.zoomMode, "wide_search");
  const narrow = F.evaluateDetection(uav({ uavZoomMode: "narrow_zoom" }), offAxis(0), {});
  assertEqual(narrow.level, "identified", "узкий зум позволяет опознание");
  assert(narrow.fovDeg < wide.fovDeg);
  // цель в 20° от оси: вне узкого FOV БпЛА, но внутри сектора наблюдения
  const side = F.evaluateDetection(uav(), offAxis(20), {});
  assertEqual(side.factors.fovInside, false);
  assertEqual(side.level, "none");
  const sideWide = F.evaluateDetection(uav({ uavZoomMode: "wide_search" }), offAxis(20), {});
  assertEqual(sideWide.factors.fovInside, true, "широкий поиск покрывает 20°");
  assert(RANK[sideWide.level] >= 1);
  const chk = F.checkOpticFov(uav(), offAxis(20), "uav_eo");
  assertEqual(chk.inside, false);
  assertEqual(F.checkOpticFov({ position: A }, offAxis(20), "uav_eo").inside, true, "без направления взгляда — осмотр кругом");
  const binoSide = F.evaluateDetection(obs({ optics: ["binoculars"], nakedEye: false, facingDeg: 90 }), offAxis(20), {});
  assertEqual(binoSide.level, "none", "бинокль 7× не видит цель в 20° от оси");
});

test("БпЛА сверху: сложный фон (лес, руины, плотная застройка) снижает обнаружение относительно поля/дороги", () => {
  const uav = { id: "uav1", kind: "uav", altitudeM: 200, position: A };
  const score = (bg) => F.evaluateDetection(uav, tgt(600, { background: bg }), {});
  const open = score("open"); const road = score("road"); const field = score("field");
  assertEqual(open.detectionScore, road.detectionScore);
  assertEqual(open.detectionScore, field.detectionScore);
  for (const bg of ["forest", "ruins", "dense_urban", "лес", "руины", "плотная застройка"]) {
    const c = score(bg);
    assert(c.detectionScore < open.detectionScore * 0.75, bg + ": " + c.detectionScore + " против " + open.detectionScore);
    assert(c.factors.uavClutterK < 1);
  }
  assertEqual(F.uavLookDownClutter({ background: "руины" }).background, "ruins");
  assert(RANK[open.level] > RANK[score("dense_urban").level]);
});

test("горизонт по диапазонам: оптика/ИК (1.06) < РЛС/КБР/GMTI (1.23) < пассивная РТР (1.5); radioHorizonKm без изменений", () => {
  assertEqual(F.HORIZON_BAND_COEFFICIENTS.optical, 1.06);
  assertEqual(F.HORIZON_BAND_COEFFICIENTS.radar, 1.23);
  assertEqual(F.HORIZON_BAND_COEFFICIENTS.sigint, 1.5);
  assertNear(F.radioHorizonKm(4, 9), 3.57 * (2 + 3), 1e-9);
  const o = F.computeBandHorizonKm(4, 9, "optical");
  const r = F.computeBandHorizonKm(4, 9, "radar");
  const s = F.computeBandHorizonKm(4, 9, "sigint");
  assertNear(o, 1.06 * 3.57 * 5, 1e-9);
  assertNear(r, 1.23 * 3.57 * 5, 1e-9);
  assertNear(s, 1.5 * 3.57 * 5, 1e-9);
  assert(o < r && r < s);
  assertNear(F.computeBandHorizonKm(4, 9, "gmti"), r, 1e-9);
  assertNear(F.computeBandHorizonM(4, 9, "ir"), 1000 * o, 1e-6);
  const d = F.evaluateDetection(obs(), tgt(500), {});
  assert(d.opticalHorizonM < d.radarHorizonM && d.radarHorizonM < d.sigintHorizonM);
  const mast = F.evaluateDetection(obs({ mountType: "mast" }), tgt(500), {});
  assert(mast.opticalHorizonM > d.opticalHorizonM, "мачта расширяет оптический горизонт");
});

test("тепловой контраст: жаркий день/полдень/прогретый бетон снижают, ночь и холод повышают; видимый канал не затронут", () => {
  const th = (env, t = {}) => F.evaluateDetection(obs({ optics: ["thermal"], nakedEye: false }), tgt(700, t), env);
  const base = th({});
  const hot = th({ temperatureC: 32 });
  const noon = th({ timeOfDay: "midday" });
  const night = th({ light: "night" });
  const cold = th({ temperatureC: -10 });
  assertEqual(base.factors.thermalContrastRegime, "neutral");
  assert(hot.detectionScore < base.detectionScore * 0.75, "жаркий день: " + hot.detectionScore + " против " + base.detectionScore);
  assertEqual(hot.factors.thermalContrastRegime, "thermal_crossover");
  assert(noon.detectionScore < base.detectionScore * 0.75, "полдень");
  assert(night.detectionScore > base.detectionScore, "ночь повышает контраст");
  assert(cold.detectionScore > base.detectionScore, "холод повышает контраст");
  const idleHot = F.thermalContrastFactor({ type: "tank" }, { temperatureC: 30 });
  const movingHot = F.thermalContrastFactor({ type: "tank", moving: true }, { temperatureC: 30 });
  assert(movingHot.factor > idleHot.factor, "прогретая движением техника контрастнее");
  assertEqual(F.evaluateDetection(obs(), tgt(500), { temperatureC: 32 }).detectionScore, F.evaluateDetection(obs(), tgt(500), {}).detectionScore);
});

test("три раздельные составляющие ослабления рельефом: цель, наблюдатель, промежуточные преграды", () => {
  const plain = F.evaluateDetection(obs(), tgt(500), {});
  assertEqual(plain.targetTerrainFactor, 1);
  assertEqual(plain.observerTerrainFactor, 1);
  assertEqual(plain.losPathFactor, 1);
  const tc = F.evaluateDetection(obs(), tgt(500, { terrainCover: "ruins" }), {});
  assert(tc.targetTerrainFactor < 1 && tc.observerTerrainFactor === 1 && tc.losPathFactor === 1);
  assert(tc.detectionScore < plain.detectionScore);
  const oc = F.evaluateDetection(obs({ viewTerrain: "forest" }), tgt(500), {});
  assert(oc.observerTerrainFactor < 1 && oc.targetTerrainFactor === 1);
  assert(oc.detectionScore < plain.detectionScore);
  const ridge = [{ distanceM: 0, elevationM: 0 }, { distanceM: 400, elevationM: 0 }, { distanceM: 500, elevationM: 30 }, { distanceM: 600, elevationM: 0 }, { distanceM: 1000, elevationM: 0 }];
  const blocked = F.evaluateDetection(obs(), tgt(1000), { terrain: ridge });
  assertEqual(blocked.losPathFactor, 0);
  const forest = F.evaluateDetection(obs(), tgt(1000), { terrain: { elevationM: 0, obstacles: [{ type: "forest", startM: 300, endM: 600 }] } });
  assert(forest.losPathFactor < 1 && forest.losPathFactor > 0, "лес вдоль луча: " + forest.losPathFactor);
  const three = F.computeTerrainAttenuation({ viewTerrain: "forest" }, { terrainCover: "trench" }, { geometricLOS: true, visibleFraction: 0.5, transmittance: 0.8 }, {});
  assertNear(three.losPathFactor, 0.4, 1e-9);
  assert(three.targetTerrainFactor < 1 && three.observerTerrainFactor < 1);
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
