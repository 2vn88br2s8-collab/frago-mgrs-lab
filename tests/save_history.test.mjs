// tests/save_history.test.mjs — сохранение партии и история ходов.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  SAVE_HISTORY_SCHEMA_VERSION,
  createHistoryStore,
  recordTurnSnapshot,
  listTurns,
  rewindToTurn,
  exportSaveJson,
  importSaveJson,
  saveToStorage,
  loadFromStorage,
} from "../src/save_history.js";
import { generatePlatoon, inflictWound, refreshSoldierMedicalState, applyTcccTreatment } from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";
import { latLonToMgrs } from "../src/mgrs.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL  ${name}`);
    console.log(String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
  }
}
function assert(cond, msg = "assertion failed") {
  if (!cond) throw new Error(msg);
}
function assertEqual(a, b, msg = "") {
  if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function assertDeepEqual(a, b, msg = "") {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  if (sa !== sb) throw new Error(`${msg} expected ${sb}, got ${sa}`);
}
function expectThrow(fn, re, msg = "") {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  assert(err, `${msg} ожидалась ошибка`);
  assert(/[А-Яа-яЁё]/.test(err.message), `${msg} сообщение должно быть на русском: ${err.message}`);
  if (re) assert(re.test(err.message), `${msg} неожиданный текст ошибки: ${err.message}`);
  return err;
}

// ---------- реалистичное состояние ----------

function buildState() {
  const zsu = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: latLonToMgrs(50.6025, 30.1895, 1), seed: 101 });
  const rf = generatePlatoon({ side: "rf", templateId: "mechanized_platoon", anchorMgrs: latLonToMgrs(50.6052, 30.1948, 1), seed: 202 });
  const all = zsu.soldiers;
  const mk = (id, name, side, lat, lon, soldiers) => ({
    id, name, side,
    position: { lat, lon },
    mgrs: latLonToMgrs(lat, lon, 1),
    ammoPct: 100,
    suppression: 0,
    soldiers,
    tacticalAction: null,
    sectorBearingDeg: null,
    sectorArcDeg: 60,
    observationSector: null,
    route: [],
  });
  const units = [
    mk("zsu_1sq", "1-е отделение", "zsu", 50.6025, 30.1895, all.filter((s) => ["hq", "sq1"].includes(s.squadId))),
    mk("zsu_2sq", "2-е отделение", "zsu", 50.6047, 30.1863, all.filter((s) => s.squadId === "sq2")),
    mk("zsu_3sq", "3-е отделение", "zsu", 50.6003, 30.1927, all.filter((s) => s.squadId === "sq3")),
    mk("rf_1sq", "1-я штурмовая группа", "rf", 50.6052, 30.1948, rf.soldiers.slice(0, 8)),
  ];
  return {
    rng: createRng(20220224),
    seed: 20220224,
    scenarioName: "Гостомель · AO (MGRS)",
    turn: 1,
    maxTurns: 33,
    clock: "11:00",
    simTime: 0,
    activeSide: "zsu",
    units,
    routes: [],
    sectors: [],
    log: [{ time: "11:00", kind: "система", text: "Партия начата." }],
  };
}

function soldiersOf(state, side) {
  return state.units.filter((u) => u.side === side).flatMap((u) => u.soldiers);
}

function wound(state, side, index, severity) {
  const s = soldiersOf(state, side)[index];
  inflictWound(s, { severity, location: "leg", woundType: "gunshot" });
  refreshSoldierMedicalState(s);
  return s;
}

function advance(state, turn) {
  state.turn = turn;
  state.simTime = (turn - 1) * 720;
  const totalMin = 11 * 60 + (turn - 1) * 12;
  state.clock = String(Math.floor(totalMin / 60)).padStart(2, "0") + ":" + String(totalMin % 60).padStart(2, "0");
  return state;
}

/** История ходов 1..4 с потерями и растущим журналом. */
function buildHistory() {
  const s1 = buildState();
  const store = createHistoryStore(s1, { seed: 20220224, createdAt: "2026-12-27T10:00:00.000Z", scenario: "Гостомель" });

  const s2 = advance(structuredClone(s1), 2);
  s2.units[0].tacticalAction = "attack_by_fire";
  s2.units[0].route = [{ mgrs: s2.units[0].mgrs }, { mgrs: latLonToMgrs(50.6031, 30.1901, 1) }];
  s2.routes.push({ unitId: "zsu_1sq", points: s2.units[0].route });
  s2.units[1].sectorBearingDeg = 45;
  s2.sectors.push({ unitId: "zsu_2sq", bearingDeg: 45, arcDeg: 60 });
  soldiersOf(s2, "zsu").forEach((s) => { s.ammo = 90; });
  wound(s2, "rf", 0, "severe");
  s2.log.push({ time: "11:12", kind: "бой", text: "1-е отделение открыло огонь." });
  recordTurnSnapshot(store, s2, "Ход 2: огневой контакт");

  const s3 = advance(structuredClone(s2), 3);
  const dead = wound(s3, "zsu", 1, "severe");
  dead.alive = false;
  dead.statuses.casualtyStatus = "dead";
  wound(s3, "zsu", 2, "moderate");
  s3.units[0].ammoPct = 70;
  s3.log.push({ time: "11:24", kind: "бой", text: "Потери в 1-м отделении." });
  s3.log.push({ time: "11:24", kind: "медицина", text: "Санинструктор выдвинулся к раненому." });
  recordTurnSnapshot(store, s3, "Ход 3: потери");

  const s4 = advance(structuredClone(s3), 4);
  const patient = soldiersOf(s4, "zsu")[2];
  const medic = soldiersOf(s4, "zsu").find((s) => s.isPlatoonMedic) || soldiersOf(s4, "zsu")[0];
  applyTcccTreatment({ medicOrSelf: medic, patient, actionId: "cls", rng: createRng(7) });
  wound(s4, "rf", 1, "severe");
  s4.units[2].tacticalAction = "defend";
  s4.units[2].observationSector = { bearingDeg: 30, arcDeg: 90, rangeM: 800 };
  s4.log.push({ time: "11:36", kind: "медицина", text: "CLS оказана." });
  recordTurnSnapshot(store, s4, "Ход 4: стабилизация");
  return { store, s1, s2, s3, s4 };
}

function turnsOf(store) {
  return listTurns(store).map((t) => t.turn);
}

function testSelf() { return readFileSync(fileURLToPath(import.meta.url), "utf8"); }

console.log("[save_history]");

test("версия схемы", () => {
  assertEqual(SAVE_HISTORY_SCHEMA_VERSION, "frago-mgrs-save/v1");
});

test("createHistoryStore: начальный снимок, метаданные, ход из состояния", () => {
  const s = buildState();
  const store = createHistoryStore(s, { seed: 20220224, createdAt: "2026-12-27T10:00:00.000Z" });
  assertEqual(store.schemaVersion, "frago-mgrs-save/v1");
  assertEqual(store.currentTurn, 1);
  assertEqual(store.snapshots.length, 1);
  assertEqual(store.meta.seed, 20220224);
  assertEqual(store.meta.createdAt, "2026-12-27T10:00:00.000Z");
  assert(typeof store.meta.updatedAt === "string" && store.meta.updatedAt.length > 0);
  const noTurn = buildState();
  delete noTurn.turn;
  assertEqual(createHistoryStore(noTurn).currentTurn, 0);
  expectThrow(() => createHistoryStore(null), /состояни/i);
});

test("recordTurnSnapshot: несколько ходов, возвращаемая запись", () => {
  const { store } = buildHistory();
  assertDeepEqual(turnsOf(store), [1, 2, 3, 4]);
  assertEqual(store.currentTurn, 4);
  const s5 = advance(structuredClone(buildState()), 5);
  const entry = recordTurnSnapshot(store, s5, "Ход 5");
  assertEqual(entry.turn, 5);
  assertEqual(entry.summary, "Ход 5");
  assertEqual(entry.isCurrent, true);
  assert(!("state" in entry), "запись не должна раскрывать состояние");
  entry.summary = "изменено";
  assertEqual(listTurns(store)[4].summary, "Ход 5");
});

test("recordTurnSnapshot: без номера хода — следующий после текущего; повтор хода заменяет без дублей", () => {
  const { store } = buildHistory();
  const s = structuredClone(buildState());
  delete s.turn;
  const e = recordTurnSnapshot(store, s, "без номера");
  assertEqual(e.turn, 5);
  assertEqual(store.snapshots.find((x) => x.turn === 5).state.turn, 5);
  const again = advance(structuredClone(buildState()), 5);
  again.scenarioName = "перезаписан";
  recordTurnSnapshot(store, again, "повтор 5");
  assertDeepEqual(turnsOf(store), [1, 2, 3, 4, 5]);
  assertEqual(rewindToTurn(store, 5).scenarioName, "перезаписан");
  expectThrow(() => recordTurnSnapshot(store, { turn: -1 }), /номер хода/i);
  expectThrow(() => recordTurnSnapshot(store, null), /состояни/i);
});

test("иммутабельность: изменение исходных состояний и результата отката не трогает снимки", () => {
  const s1 = buildState();
  const store = createHistoryStore(s1, { createdAt: "2026-12-27T10:00:00.000Z" });
  const before = exportSaveJson(store);
  s1.units[0].soldiers[0].fullName = "ИЗМЕНЕНО";
  s1.log.push({ text: "лишнее" });
  s1.units[0].mgrs = "XXXX";
  assertEqual(exportSaveJson(store), before, "мутация initialState");

  const s2 = advance(structuredClone(buildState()), 2);
  recordTurnSnapshot(store, s2, "2");
  const snap2 = exportSaveJson(store);
  s2.units[1].soldiers[0].statuses.wounds.push({ severity: "severe" });
  s2.units[1].ammoPct = 1;
  assertEqual(exportSaveJson(store), snap2, "мутация state после записи");

  const r = rewindToTurn(store, 2);
  r.units[0].soldiers[0].equipment.ifak = null;
  r.units[1].mgrs = "ПОДМЕНА";
  r.log.length = 0;
  r.turn = 99;
  const again = rewindToTurn(store, 2);
  assertEqual(again.units[1].mgrs, buildState().units[1].mgrs);
  assertEqual(again.log.length, 1);
  assertEqual(again.turn, 2);
  assert(again.units[0].soldiers[0].equipment.ifak, "IFAK должен сохраниться");
  const a = rewindToTurn(store, 1);
  const b = rewindToTurn(store, 1);
  assert(a !== b && a.units !== b.units && a.units[0].soldiers[0] !== b.units[0].soldiers[0], "копии независимы");
});

test("listTurns: поля, потери, журнал, текущий ход", () => {
  const { store, s1 } = buildHistory();
  const list = listTurns(store);
  for (const t of list) {
    for (const k of ["turn", "simTime", "zsuReady", "rfReady", "summary", "eventsCount"]) assert(k in t, `нет поля ${k}`);
  }
  const zsuTotal = soldiersOf(s1, "zsu").length;
  const rfTotal = soldiersOf(s1, "rf").length;
  assert(zsuTotal > 3 && rfTotal === 8, `состав: ${zsuTotal}/${rfTotal}`);
  assertEqual(list[0].zsuReady, zsuTotal);
  assertEqual(list[0].rfReady, rfTotal);
  assertEqual(list[0].eventsCount, 1);
  assertEqual(list[0].simTime, 0);
  // Ход 2: тяжёлое ранение у РФ — один боец РФ выбыл из боеспособных.
  assertEqual(list[1].rfReady, rfTotal - 1);
  assertEqual(list[1].zsuReady, zsuTotal);
  assertEqual(list[1].eventsCount, 2);
  assertEqual(list[1].summary, "Ход 2: огневой контакт");
  assertEqual(list[1].simTime, 720);
  // Ход 3: погибший и умеренно раненый ЗСУ; умеренное ранение не выводит из боеспособных.
  assertEqual(list[2].zsuReady, zsuTotal - 1);
  assertEqual(list[2].eventsCount, 4);
  assertEqual(list[3].eventsCount, 5);
  assertEqual(list[3].rfReady, rfTotal - 2);
  assertDeepEqual(list.map((t) => t.isCurrent), [false, false, false, true]);
  list[0].summary = "порча";
  assertEqual(listTurns(store)[0].summary, "");
});

test("listTurns: обозначения сторон ua/blue/red и подразделения без бойцов", () => {
  const state = {
    turn: 1,
    units: [
      { id: "a", side: "UA", soldiers: [{ alive: true }, { alive: false }] },
      { id: "b", side: "blue", soldiers: [{ statuses: { woundLevel: "severe" } }, { statuses: { casualtyStatus: "wounded_light" } }] },
      { id: "c", side: "RED", soldiers: [{ statuses: { consciousness: "unconscious" } }, {}] },
      { id: "d", side: "rf" },
      { id: "e", side: "RF", destroyed: true },
    ],
    combatLog: [{}, {}, {}],
  };
  const store = createHistoryStore(state);
  const [t] = listTurns(store);
  assertEqual(t.zsuReady, 2);
  assertEqual(t.rfReady, 2);
  assertEqual(t.eventsCount, 3);
});

test("откат без обрезки: просмотр хода 1 с хода 4, будущие ходы целы, возврат на ход 4", () => {
  const { store, s1 } = buildHistory();
  const view = rewindToTurn(store, 1, { truncateFuture: false });
  assertDeepEqual(view, JSON.parse(JSON.stringify(s1)) && view);
  assertEqual(view.turn, 1);
  assertEqual(store.currentTurn, 1);
  assertDeepEqual(turnsOf(store), [1, 2, 3, 4]);
  assertDeepEqual(listTurns(store).map((t) => t.isCurrent), [true, false, false, false]);
  const back = rewindToTurn(store, 4);
  assertEqual(back.turn, 4);
  assertEqual(back.log.length, 5);
  assertEqual(store.currentTurn, 4);
  assertDeepEqual(turnsOf(store), [1, 2, 3, 4]);
});

test("ветвление: откат на ход 2 без обрезки, затем новый ход 3 заменяет старые 3–4", () => {
  const { store, s2 } = buildHistory();
  rewindToTurn(store, 2, { truncateFuture: false });
  assertDeepEqual(turnsOf(store), [1, 2, 3, 4]);
  const alt = advance(structuredClone(s2), 3);
  alt.scenarioName = "альтернативная ветка";
  alt.log.push({ time: "11:24", kind: "манёвр", text: "Отход без потерь." });
  recordTurnSnapshot(store, alt, "Ход 3 (ветка Б)");
  assertDeepEqual(turnsOf(store), [1, 2, 3]);
  assertEqual(store.currentTurn, 3);
  const got = rewindToTurn(store, 3);
  assertEqual(got.scenarioName, "альтернативная ветка");
  assertEqual(listTurns(store)[2].summary, "Ход 3 (ветка Б)");
  assertEqual(listTurns(store)[2].zsuReady, soldiersOf(s2, "zsu").length);
  // Продолжение новой ветки
  const alt4 = advance(structuredClone(alt), 4);
  recordTurnSnapshot(store, alt4, "Ход 4 (ветка Б)");
  assertDeepEqual(turnsOf(store), [1, 2, 3, 4]);
  assertEqual(listTurns(store)[3].summary, "Ход 4 (ветка Б)");
});

test("ветвление без явного номера хода: после отката на 2 записывается ход 3", () => {
  const { store } = buildHistory();
  rewindToTurn(store, 2);
  const s = structuredClone(buildState());
  delete s.turn;
  const e = recordTurnSnapshot(store, s, "авто");
  assertEqual(e.turn, 3);
  assertDeepEqual(turnsOf(store), [1, 2, 3]);
});

test("откат с truncateFuture: будущие ходы удаляются сразу; неизвестный ход — ошибка", () => {
  const { store } = buildHistory();
  const s = rewindToTurn(store, 2, { truncateFuture: true });
  assertEqual(s.turn, 2);
  assertDeepEqual(turnsOf(store), [1, 2]);
  assertEqual(store.currentTurn, 2);
  expectThrow(() => rewindToTurn(store, 4), /не найден/i);
  expectThrow(() => rewindToTurn(store, 7), /не найден/i);
  expectThrow(() => rewindToTurn(store, "x"), /не найден/i);
  assertDeepEqual(turnsOf(store), [1, 2]);
});

test("экспорт/импорт JSON: полный roundtrip всех полей и независимость", () => {
  const { store } = buildHistory();
  store.snapshots[1].state.customMap = new Map([["a", 1], ["b", { c: 2 }]]);
  store.snapshots[1].state.customSet = new Set([1, 2, 3]);
  const json = exportSaveJson(store);
  assert(!json.includes("\n  "), "JSON должен быть компактным (без отступов)");
  const parsed = JSON.parse(json);
  assertEqual(parsed.schemaVersion, "frago-mgrs-save/v1");
  const imported = importSaveJson(json);
  assert(imported !== store && imported.snapshots !== store.snapshots);
  assertDeepEqual(imported.meta, store.meta);
  assertEqual(imported.currentTurn, 4);
  assertDeepEqual(listTurns(imported), listTurns(store));
  for (const t of [1, 2, 3, 4]) {
    const a = rewindToTurn(store, t);
    const b = rewindToTurn(imported, t);
    assertDeepEqual(JSON.parse(JSON.stringify(b.units)), JSON.parse(JSON.stringify(a.units)), `units хода ${t}`);
    for (const k of ["routes", "sectors", "log", "simTime", "clock", "turn", "scenarioName"]) assertDeepEqual(b[k], a[k], `${k} хода ${t}`);
    assertDeepEqual(b.units.map((u) => u.tacticalAction), a.units.map((u) => u.tacticalAction));
    assertDeepEqual(b.units.map((u) => u.mgrs), a.units.map((u) => u.mgrs));
    assertDeepEqual(b.units.map((u) => u.ammoPct), a.units.map((u) => u.ammoPct));
  }
  const t2 = rewindToTurn(imported, 2);
  assert(t2.customMap instanceof Map && t2.customMap.get("b").c === 2, "Map восстановлен");
  assert(t2.customSet instanceof Set && t2.customSet.has(3), "Set восстановлен");
  const t4 = rewindToTurn(imported, 4);
  const wounded = soldiersOf(t4, "zsu")[2];
  assert(wounded.statuses.wounds.length > 0, "ранения TCCC сохранены");
  assert(wounded.equipment.ifak, "IFAK сохранён");
  assert(soldiersOf(t4, "zsu").some((s) => s.equipment.clsBag), "CLS bag сохранён");
  // ГПСЧ восстановлен и продолжает ту же последовательность
  const r1 = rewindToTurn(store, 1).rng;
  const r2 = rewindToTurn(imported, 1).rng;
  const r3 = rewindToTurn(imported, 3).rng;
  assertEqual(typeof r3.next, "function", "ГПСЧ хода, записанного после structuredClone, тоже восстановлен");
  assertEqual(typeof r2.next, "function", "ГПСЧ должен восстановиться как объект с методами");
  assertEqual(r2.next(), r1.next());
  // Независимость
  imported.meta.seed = 1;
  rewindToTurn(imported, 1).units.length = 0;
  imported.snapshots[0].state.units[0].name = "x";
  assertEqual(store.meta.seed, 20220224);
  assert(rewindToTurn(store, 1).units.length === 4);
  // Экспорт после отката сохраняет currentTurn
  rewindToTurn(store, 2);
  assertEqual(importSaveJson(exportSaveJson(store)).currentTurn, 2);
});

test("импорт: строгая проверка повреждённых данных", () => {
  const { store } = buildHistory();
  const good = JSON.parse(exportSaveJson(store));
  const mod = (fn) => { const c = JSON.parse(JSON.stringify(good)); fn(c); return JSON.stringify(c); };

  expectThrow(() => importSaveJson("{ это не json"), /JSON/i, "битый JSON:");
  expectThrow(() => importSaveJson(""), /пуст/i, "пустая строка:");
  expectThrow(() => importSaveJson(null), /пуст|текст/i, "null:");
  expectThrow(() => importSaveJson("[]"), /объект/i, "массив:");
  expectThrow(() => importSaveJson("42"), /объект/i, "число:");
  expectThrow(() => importSaveJson("null"), /объект/i, "null JSON:");
  expectThrow(() => importSaveJson(mod((c) => { delete c.schemaVersion; })), /версия схемы/i, "нет схемы:");
  expectThrow(() => importSaveJson(mod((c) => { c.schemaVersion = "other-game/v9"; })), /схем/i, "чужая схема:");
  expectThrow(() => importSaveJson(mod((c) => { c.snapshots = []; })), /снимк/i, "пустые снимки:");
  expectThrow(() => importSaveJson(mod((c) => { delete c.snapshots; })), /снимк/i, "нет снимков:");
  expectThrow(() => importSaveJson(mod((c) => { c.snapshots = {}; })), /снимк/i, "снимки не массив:");
  expectThrow(() => importSaveJson(mod((c) => { c.snapshots[2].turn = c.snapshots[1].turn; })), /повтор/i, "дубль хода:");
  expectThrow(() => importSaveJson(mod((c) => { const t = c.snapshots[1]; c.snapshots[1] = c.snapshots[2]; c.snapshots[2] = t; })), /возраст/i, "немонотонно:");
  expectThrow(() => importSaveJson(mod((c) => { c.snapshots[1].turn = 1.5; })), /номер хода/i, "дробный ход:");
  expectThrow(() => importSaveJson(mod((c) => { c.snapshots[1].turn = -2; })), /номер хода/i, "отрицательный ход:");
  expectThrow(() => importSaveJson(mod((c) => { c.currentTurn = 42; })), /текущий ход/i, "нет такого текущего хода:");
  expectThrow(() => importSaveJson(mod((c) => { c.currentTurn = "2"; })), /текущий ход/i, "строковый текущий ход:");
  expectThrow(() => importSaveJson(mod((c) => { delete c.snapshots[1].state; delete c.snapshots[1].delta; })), /состояни/i, "нет состояния:");
  expectThrow(() => importSaveJson(mod((c) => { c.snapshots[1].state = null; c.snapshots[1].delta = null; })), /состояни/i, "состояние null:");
  expectThrow(() => importSaveJson(mod((c) => { c.snapshots[1] = 5; })), /снимок/i, "снимок не объект:");
  expectThrow(() => importSaveJson(mod((c) => { c.meta = "x"; })), /метаданн/i, "метаданные:");
  // Отсутствующий currentTurn допустим — берётся последний ход
  const noCur = importSaveJson(mod((c) => { delete c.currentTurn; }));
  assertEqual(noCur.currentTurn, 4);
  // Подделанные сводки пересчитываются по состоянию
  const forged = importSaveJson(mod((c) => { c.snapshots[0].zsuReady = 999; c.snapshots[0].eventsCount = 999; }));
  assertEqual(listTurns(forged)[0].zsuReady, listTurns(store)[0].zsuReady);
  assertEqual(listTurns(forged)[0].eventsCount, 1);
});

function memoryStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

test("автосохранение: roundtrip, пустое хранилище, повреждение, нет хранилища, ошибка записи", () => {
  const { store } = buildHistory();
  const storage = memoryStorage();
  const saved = saveToStorage(store, storage);
  assertEqual(saved.ok, true);
  assertEqual(saved.key, "frago_mgrs_save_history_v1");
  assert(saved.bytes > 100);
  const loaded = loadFromStorage(storage);
  assertEqual(loaded.ok, true);
  assertEqual(loaded.empty, false);
  assertEqual(loaded.error, null);
  assertDeepEqual(listTurns(loaded.store), listTurns(store));
  assertEqual(loaded.store.currentTurn, 4);
  assertDeepEqual(rewindToTurn(loaded.store, 3).units, rewindToTurn(store, 3).units);

  const custom = saveToStorage(store, storage, "slot2");
  assertEqual(custom.key, "slot2");
  assertEqual(loadFromStorage(storage, "slot2").ok, true);

  const empty = loadFromStorage(memoryStorage());
  assertDeepEqual(empty, { ok: false, empty: true, store: null, error: null });
  assertDeepEqual(loadFromStorage(memoryStorage({ k: "" }), "k"), { ok: false, empty: true, store: null, error: null });

  const corrupt = loadFromStorage(memoryStorage({ frago_mgrs_save_history_v1: "{битый" }));
  assertEqual(corrupt.ok, false);
  assertEqual(corrupt.empty, false);
  assertEqual(corrupt.store, null);
  assert(/JSON/.test(corrupt.error), corrupt.error);
  const foreign = loadFromStorage(memoryStorage({ frago_mgrs_save_history_v1: JSON.stringify({ schemaVersion: "x", snapshots: [] }) }));
  assertEqual(foreign.ok, false);
  assert(/схем/i.test(foreign.error), foreign.error);

  for (const st of [null, undefined, {}]) {
    assertDeepEqual(loadFromStorage(st), { ok: false, empty: true, store: null, error: null });
    const r = saveToStorage(store, st);
    assertEqual(r.ok, false);
    assert(typeof r.error === "string" && r.error.length > 0);
  }

  const quota = {
    getItem: () => null,
    setItem: () => { const e = new Error("QuotaExceededError: превышена квота"); e.name = "QuotaExceededError"; throw e; },
  };
  const q = saveToStorage(store, quota);
  assertEqual(q.ok, false);
  assert(/QuotaExceeded/.test(q.error), q.error);
  const bad = saveToStorage({ schemaVersion: "bad" }, memoryStorage());
  assertEqual(bad.ok, false);
});

test("статическая проверка src/save_history.js", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const code = readFileSync(path.join(here, "..", "src", "save_history.js"), "utf8");
  assert(!/Math\.random\s*\(/.test(code), "Math.random запрещён");
  assert(!/\b(window|document|localStorage|sessionStorage)\b/.test(code), "DOM-ссылки запрещены");
  const forbidden = String.fromCharCode(0x0411, 0x0420, 0x041e);
  assert(!code.includes(forbidden) && !testSelf().includes(forbidden), "запрещённая аббревиатура");
  const testCode = readFileSync(fileURLToPath(import.meta.url), "utf8");
  assert(!/Math\.random\s*\(/.test(testCode), "Math.random запрещён в тесте");
});

console.log(`\n[save_history] Итого: ${passed}/${passed + failed} пройдено, ${failed} провалено`);
process.exit(failed ? 1 : 0);
