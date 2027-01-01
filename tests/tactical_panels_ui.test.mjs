// tests/tactical_panels_ui.test.mjs — unit-тесты UI Блоков 9 (9.1–9.6) и 10 (10.2–10.4, 10.6).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TACTICAL_LAYER_DEFS,
  LOS_HEIGHT_OPTIONS,
  defaultTacticalLayerFlags,
  anyTacticalLayerOn,
  buildTacticalOverlayGeometry,
  advanceRuler,
  formatRulerLabel,
  describeMapPointForCard,
  buildMapPointCardHtml,
  buildOobInput,
  buildOobViewModel,
  cameraTargetToLatLon,
  evaluateFireOrderForUi,
  buildFireRefusalModel,
  createManualBattleRecording,
  describeRecordingRu,
  createReplayController,
  REPLAY_PLAYBACK_SPEEDS,
  getOvtCatalogCached,
  queryOvtCatalog,
  OVT_SIDE_FILTERS,
  ensureHigherHqState,
  buildReservePanelModel,
  commitBattalionReserve,
  requestHigherHqSupport,
} from "../ui/tactical_panels.js";
import { createHistoryStore, recordTurnSnapshot } from "../src/save_history.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

const A = { lat: 50.6025, lon: 30.1895 };
const B = { lat: 50.6052, lon: 30.1948 };

function demoState() {
  return {
    turn: 1,
    clock: "11:00",
    fowEnabled: true,
    selectedUnitId: "zsu_1",
    units: [
      { id: "zsu_1", name: "1-е отд.", side: "zsu", position: { ...A }, fireTargetId: "rf_1", sectorBearingDeg: 45, sectorArcDeg: 60, tacticalAction: "ambush" },
      { id: "zsu_2", name: "2-е отд.", side: "zsu", position: { lat: 50.6000, lon: 30.1800 }, comms: { status: "lost" } },
      { id: "rf_1", name: "РФ 1", side: "rf", position: { ...B } },
      { id: "rf_2", name: "РФ 2 (скрыт)", side: "rf", position: { lat: 50.6200, lon: 30.2200 } },
    ],
    hq: [{ id: "hq_zsu", side: "zsu", position: { lat: 50.5990, lon: 30.1850 } }],
    intelView: { enemyContacts: [{ unitId: "rf_1", contactLevel: "identified", position: { ...B } }] },
    intelVisibleEnemyIds: ["rf_1"],
    sensorEvents: [],
  };
}

test("1. Слои: 8 тактических слоёв, все выключены по умолчанию", () => {
  const f = defaultTacticalLayerFlags();
  assert(TACTICAL_LAYER_DEFS.length === 8, "ожидалось 8 слоёв, есть " + TACTICAL_LAYER_DEFS.length);
  assert(Object.values(f).every((v) => v === false), "все слои должны быть выключены");
  assert(!anyTacticalLayerOn(f), "anyTacticalLayerOn = false");
  const keys = TACTICAL_LAYER_DEFS.map((d) => d.key);
  for (const k of ["losField", "elevation", "rangeRings", "fireSectors", "fireVectors", "commsNet", "cbr", "ruler"]) assert(keys.includes(k), "нет слоя " + k);
  assert(LOS_HEIGHT_OPTIONS.map((h) => h.labelRu).join("/") === "Пехота/Техника/БпЛА", "высоты цели LOS");
  const mapSrc = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  assert(/losField: false/.test(mapSrc) && /ruler: false/.test(mapSrc), "карта: тактические слои выключены по умолчанию");
});

test("2. Геометрия слоёв 9.2/9.4: кольца, секторы, векторы, связь; скрытый противник не рисуется", () => {
  const g = buildTacticalOverlayGeometry(demoState());
  assert(g.rangeRings.some((r) => r.side === "zsu" && r.kind === "sensor") && g.rangeRings.some((r) => r.kind === "weapon"), "кольца своих");
  assert(g.rangeRings.some((r) => r.side === "rf"), "кольца обнаруженного противника");
  const rfRingCount = g.rangeRings.filter((r) => r.side === "rf").length;
  assert(rfRingCount === 2, "скрытый rf_2 не должен давать кольца, колец РФ: " + rfRingCount);
  assert(g.fireSectors.length === 1 && g.fireSectors[0].bearingDeg === 45, "сектор засады");
  assert(g.fireVectors.length === 1 && g.fireVectors[0].to.lat === B.lat, "вектор огня к цели");
  assert(g.commsLines.length === 2 && g.commsLines.some((l) => l.lost), "линии КП → отделения, одна с потерей связи");
});

test("3. Линейка: клик А → клик Б даёт метры и азимут, третий клик начинает заново", () => {
  let r = advanceRuler(null, A);
  assert(r.a && !r.b, "точка А");
  assert(/кликните точку Б/.test(formatRulerLabel(r)), "подсказка Б");
  r = advanceRuler(r, B);
  assert(r.b && r.distanceM > 400 && r.distanceM < 600, "дистанция ~480 м: " + r.distanceM);
  assert(r.azimuthDeg >= 40 && r.azimuthDeg <= 60, "азимут на северо-восток: " + r.azimuthDeg);
  assert(/м · азимут/.test(formatRulerLabel(r)), "подпись линейки");
  const r3 = advanceRuler(r, { lat: 50.61, lon: 30.2 });
  assert(r3.a && !r3.b, "новый отсчёт");
});

test("4. 9.3 Справка по точке: MGRS, высота, Skyline, местность/грунт, уклон, погода; UTM сохранён", () => {
  const wp = { ...A, eastingM: 301123, northingM: 5609393, utm: { zone: 36, hemisphere: "N", eastingM: 301123, northingM: 5609393 }, mgrs: "x" };
  const d = describeMapPointForCard(wp, { weather: { labelRu: "Дождь", temperatureC: 4 } });
  assert(/^36U/.test(d.mgrs), "MGRS: " + d.mgrs);
  assert(Number.isFinite(d.elevationM) && Number.isFinite(d.skylineElevationM), "высоты");
  assert(d.landCoverRu && d.soilRu && Number.isFinite(d.slopeDeg), "местность/грунт/уклон");
  assert(/Дождь/.test(d.weatherRu), "погода: " + d.weatherRu);
  const html = buildMapPointCardHtml(wp, {});
  for (const s of ["MGRS", "Высота земли", "Skyline", "Местность / грунт", "Уклон", "Локальная погода", "UTM:", "infoClose"]) assert(html.includes(s), "в карточке нет: " + s);
  assert(!html.includes("NaN"), "NaN в карточке");
});

test("5. 9.5 OOB: горячие точки, свои вне контакта, контакты без наших + cameraTarget", () => {
  const st = demoState();
  const input = buildOobInput(st);
  assert(input.friendlyUnits.length === 2 && input.contacts.length === 1, "вход OOB");
  const v = buildOobViewModel(st);
  assert(v.hotspots.length === 1, "одна горячая точка: " + v.hotspots.length);
  assert(v.hotspots[0].friendly[0].id === "zsu_1" && v.hotspots[0].enemyContacts[0].id === "rf_1", "связка свой ↔ противник");
  assert(v.friendlyIdle.length === 1 && v.friendlyIdle[0].id === "zsu_2", "свои вне контакта");
  const ll = cameraTargetToLatLon(v.hotspots[0].cameraTarget);
  assert(ll && Math.abs(ll.lat - 50.6038) < 0.01 && Math.abs(ll.lon - 30.192) < 0.01, "cameraTarget -> lat/lon: " + JSON.stringify(ll));
  const st2 = demoState();
  st2.fowEnabled = false;
  const v2 = buildOobViewModel(st2);
  assert(v2.unengagedEnemyContacts.length === 1 && v2.unengagedEnemyContacts[0].id === "rf_2", "контакт противника без наших");
});

test("6. 9.6 Отказ огня: мягкие ROE/WRA допускают «Всё равно выстрелить», жёсткие — нет", () => {
  const shooter = { id: "a", side: "zsu", position: { ...A }, roe: "weapons_hold" };
  const target = { id: "b", side: "rf", position: { ...B } };
  const soft = buildFireRefusalModel(evaluateFireOrderForUi(shooter, target, {}));
  assert(soft.blocked && soft.soft.length === 1 && soft.hard.length === 0, "мягкий запрет");
  assert(soft.allowManualOverride && soft.overrideLabelRu === "Всё равно выстрелить", "кнопка ручного подтверждения");
  const hard = buildFireRefusalModel(evaluateFireOrderForUi({ ...shooter, ammoPct: 0, ammo: 0 }, target, {}));
  assert(hard.hard.length >= 1 && !hard.allowManualOverride && hard.overrideLabelRu === null, "жёсткий запрет без override");
  const ok = buildFireRefusalModel(evaluateFireOrderForUi({ id: "a", position: { ...A } }, target, {}));
  assert(!ok.blocked, "без запретов");
  const forced = evaluateFireOrderForUi(shooter, target, {}, { manualOverride: true });
  assert(forced.canFire && forced.manualOverrideApplied, "ручное подтверждение разрешает огонь");
});

test("7. 10.2/10.3 Ручное сохранение и контроллер повтора без тумана войны", () => {
  const store = createHistoryStore({ turn: 1, units: [{ id: "zsu_1", side: "zsu", position: { ...A } }, { id: "rf_1", side: "rf", position: { ...B }, detected: false }] }, { seed: 1 });
  recordTurnSnapshot(store, { turn: 2, units: [] }, "Ход 2");
  recordTurnSnapshot(store, { turn: 3, units: [] }, "Ход 3");
  const rec = createManualBattleRecording(store, { titleRu: "Тест" });
  assert(rec.saveMode === "manual" && rec.snapshots.length === 3, "ручная запись из 3 снимков");
  assert(/Бой сохранён вручную/.test(describeRecordingRu(rec)), "подтверждение на русском");
  const c = createReplayController(rec);
  let s = c.getState();
  assert(s.fogOfWarLifted === true && s.totalTurns === 3 && s.currentIndex === 0, "повтор без тумана войны");
  assert(c.getFrame().units.find((u) => u.id === "rf_1")?.visible === true, "скрытый противник раскрыт в повторе");
  c.stepForward(); assert(c.getState().currentIndex === 1, "шаг вперёд");
  c.stepBackward(); assert(c.getState().currentIndex === 0, "шаг назад");
  c.seekTurn(2); assert(c.getState().currentIndex === 2, "ползунок");
  for (const sp of [1, 2, 4]) assert(c.setPlaybackSpeed(sp) === sp, "скорость " + sp);
  assert(REPLAY_PLAYBACK_SPEEDS.join(",") === "1,2,4", "скорости 1x/2x/4x");
  c.setPlaybackSpeed(1); c.seekTurn(0); c.play(); assert(c.getState().isPlaying, "play");
  c.tickPlayback(); assert(c.getState().currentIndex === 1, "tick");
  c.pause(); assert(!c.getState().isPlaying, "pause");
});

test("8. 10.4 ОВТ: 92 образца, фильтры по категории, стороне и поиску", () => {
  const cat = getOvtCatalogCached();
  assert(cat.counts.total === 92 && cat.entries.length === 92, "92 образца: " + cat.counts.total);
  assert(cat.title === "ОВТ", "заголовок ОВТ");
  assert(OVT_SIDE_FILTERS.map((s) => s.labelRu).join("/") === "Все/ЗСУ/РФ", "стороны");
  const armor = queryOvtCatalog({ category: "armor_vehicles" });
  assert(armor.length === cat.counts.byCategory.armor_vehicles && armor.every((e) => e.category === "armor_vehicles"), "фильтр категории");
  const rf = queryOvtCatalog({ side: "rf" });
  assert(rf.length > 0 && rf.every((e) => e.side === "rf" || e.side === "both"), "фильтр стороны РФ");
  const found = queryOvtCatalog({ text: "АГС-17" });
  assert(found.some((e) => e.id === "weapon_ags17"), "поиск АГС-17");
});

test("9. 10.6 Резерв и штаб: ввод резерва, залп и доразведка старшего начальника", () => {
  const st = { turn: 2, seed: 5 };
  const hq = ensureHigherHqState(st);
  assert(ensureHigherHqState(st) === hq, "состояние штаба создаётся один раз");
  let m = buildReservePanelModel(hq);
  assert(m.reserves.length === 2 && m.reserves.every((r) => r.available && r.statusRu === "в резерве"), "резервы доступны");
  const c = commitBattalionReserve(hq, m.reserves[0].id, { entryPoint: { ...A }, turn: 2 });
  assert(c.ok && c.status === "deploying", "резерв выдвигается: " + JSON.stringify(c));
  const again = commitBattalionReserve(hq, m.reserves[0].id, { entryPoint: { ...A }, turn: 2 });
  assert(!again.ok, "повторный ввод запрещён");
  const salvo = requestHigherHqSupport(hq, { type: "higher_fire_salvo", target: { ...B }, turn: 2 });
  const recon = requestHigherHqSupport(hq, { type: "higher_recon", target: { ...B }, turn: 2 });
  // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
  const refusalData = JSON.parse(fs.readFileSync(path.join(ROOT, "data/orbat_catalog.json"), "utf8")).higherHqSupport.refusalReasonsRu;
  const refusal = refusalData.notInStructure;
  assert(refusal === "Отказано: нет в штате батальона.", "причина отказа задана в данных");
  for (const res of [salvo, recon]) {
    assert(!res.ok && res.reasonCode === "not_in_structure" && res.reasonRu === refusal, "запросы отклонены: " + JSON.stringify(res));
  }
  m = buildReservePanelModel(hq);
  assert(m.reserves[0].status === "deploying" && !m.reserves[0].available, "статус резерва обновлён");
  // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
  assert(m.requests.length === 0 && m.salvosRemaining === m.maxSalvos && m.reconRemaining === m.maxReconRequests, "очередь и лимиты не изменились");
  assert(m.higherHqRefusalRu === refusal, "панель штаба содержит причину отказа");
  assert(m.salvoPresets.length === 0 && m.reconPresets.length === 0, "без разрешения сценария средств старшего начальника нет");
  st.scenario = { higherHqSupport: { zsu: { fire: ["brigade_mlrs_section"], recon: ["brigade_uav"] }, rf: { fire: ["brigade_155_battery"], recon: ["brigade_rtr"] } } };
  m = buildReservePanelModel(hq, st);
  // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
  assert(m.salvoPresets.length === 0 && m.reconPresets.length === 0, "старые выделения сценария не дают средств старшего начальника");
  assert(m.higherHqRefusalRu === refusal, "для старых выделений панель показывает причину отказа");
  st.scenario.higherHqSupport = false;
  m = buildReservePanelModel(hq, st);
  assert(m.salvoPresets.length === 0 && m.reconPresets.length === 0, "отозванная поддержка не показывается");
});

test("10. Гигиена: без Math.random, без запрещённой аббревиатуры, строго «ОВТ»", () => {
  const files = ["ui/tactical_panels.js", "ui/mgrs_app.js", "ui/mgrs_map_layer.js", "ui/tactical_tablet.css", "tests/tactical_panels_ui.test.mjs", "tests/real_hud_shell_ui.mjs"];
  const rnd = "Math." + "random(";
  const bad = String.fromCharCode(0x411, 0x420, 0x41e);
  const badOvt = "О" + "ОВТ";
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!src.includes(rnd), f + ": найден недетерминированный вызов");
    assert(!src.includes(bad), f + ": найдена запрещённая аббревиатура");
    assert(!src.includes(badOvt), f + ": найдено «" + badOvt + "»");
  }
  const panels = fs.readFileSync(path.join(ROOT, "ui/tactical_panels.js"), "utf8");
  assert(!/addEventListener\(\s*["']mousemove/.test(panels), "справка не должна открываться по наведению");
});

console.log(`\nИтог: ${passed} PASS, ${failed} FAIL`);
if (failed) process.exit(1);
