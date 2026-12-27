// Тесты Волны B: трофейная рация противника, проверка связи командиром, kill-switch / смена ключей.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as CR from "../src/captured_radio.js";
import * as SF from "../src/sensor_fusion.js";
import { offsetMeters } from "../src/mgrs.js";

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;
const srcText = readFileSync(new URL("../src/captured_radio.js", import.meta.url), "utf8");
const J = (o) => JSON.stringify(o);
const rt = (o) => JSON.parse(J(o));

const captor = { id: "ua_sq1", side: "zsu", position: at(0, 0) };
const enemy = (extra = {}) => ({ id: "rf_sq2", name: "2-е мотострелковое отделение", side: "rf", position: at(40, 30), destroyed: true, networkId: "rf_net_1", ...extra });

suite("Захват трофейной станции");

test("успешный захват разных моделей: Motorola/Harris/Либідь/Азарт — digital_remote_kill, Акведук — analog_rekey", () => {
  const expect = { Motorola: "digital_remote_kill", Harris: "digital_remote_kill", "Либідь": "digital_remote_kill", "Азарт": "digital_remote_kill", "Акведук": "analog_rekey" };
  for (const [model, cls] of Object.entries(expect)) {
    const c = CR.captureEnemyRadio(captor, enemy({ radioId: model }), { turn: 3, seed: 11 });
    assert(c.ok && c.captured, model + ": " + c.reason);
    assertEqual(c.status, "active");
    assertEqual(c.radioClass, cls, model);
    assertEqual(c.networkId, "rf_net_1");
    assertEqual(c.sourceUnitId, "rf_sq2");
    assertEqual(c.capturedByUnitId, "ua_sq1");
    assertEqual(c.capturedAtTurn, 3);
    assertEqual(c.seed, 11);
    assertEqual(c.compromiseStage, "unnoticed");
    assertEqual(c.noResponseTurns, 0);
    assertEqual(c.killedAtTurn, null);
    assertEqual(c.killReason, null);
    assert(c.logEntries.length >= 1 && /Захвачена трофейная радиостанция/.test(c.logEntries[0].text));
  }
  assertEqual(CR.captureEnemyRadio(captor, enemy({ radioId: "Акведук" }), { seed: 1 }).killReason, null);
  assertEqual(CR.classifyRadioKillCapability(CR.resolveCapturedRadioModel("analog")), "analog_rekey");
});

test("отказ: вне дистанции, подразделение не нейтрализовано, станция уничтожена", () => {
  const far = CR.captureEnemyRadio({ ...captor, position: at(500, 0) }, enemy({ radioId: "Harris" }), { turn: 1 });
  assertEqual(far.ok, false);
  assertEqual(far.failureCode, "out_of_distance");
  assert(/дистанция/.test(far.logEntries[0].text));
  const cfg = CR.captureEnemyRadio({ ...captor, position: at(250, 0) }, enemy(), { maxCaptureDistanceM: 300 });
  assert(cfg.ok, "настраиваемая дистанция");
  const alive = CR.captureEnemyRadio(captor, enemy({ destroyed: false }), {});
  assertEqual(alive.failureCode, "enemy_not_neutralized");
  const captured = CR.captureEnemyRadio(captor, enemy({ destroyed: false, captured: true }), {});
  assert(captured.ok, "захваченное в плен подразделение");
  const dead = CR.captureEnemyRadio(captor, enemy({ radioCondition: "destroyed" }), {});
  assertEqual(dead.failureCode, "radio_destroyed");
  // повреждённая станция — детерминированный бросок на восстановление
  const a = CR.captureEnemyRadio(captor, enemy({ radioCondition: "damaged" }), { seed: 4 });
  const b = CR.captureEnemyRadio(captor, enemy({ radioCondition: "damaged" }), { seed: 4 });
  assertEqual(J(a), J(b));
  assertEqual(CR.captureEnemyRadio(captor, enemy({ radioCondition: "damaged" }), { forceSalvage: false }).failureCode, "salvage_failed");
  assert(CR.captureEnemyRadio(captor, enemy({ radioCondition: "damaged" }), { forceSalvage: true }).ok);
});

suite("Прослушка радиосети");

const netUnits = [
  { id: "rf_sq2", side: "rf", networkId: "rf_net_1", position: at(40, 30), callsign: "Берёза-1", name: "2-е отделение" },
  { id: "rf_sq3", side: "rf", networkId: "rf_net_1", position: at(1800, 1500), callsign: "Берёза-2", name: "3-е мотострелковое отделение 1-го взвода", echelon: "squad", vehicleType: "БТР" },
  { id: "rf_plt", side: "rf", networkId: "rf_net_1", position: at(2200, 900), callsign: "Берёза", name: "1-й мотострелковый взвод", echelon: "platoon" },
  { id: "rf_other", side: "rf", networkId: "rf_net_9", position: at(1000, 1000), callsign: "Сосна-3", name: "чужая сеть" },
];

test("активная станция раскрывает ОРБАТ, позывные и переговоры своей сети, чужая сеть не утекает", () => {
  const c = CR.captureEnemyRadio(captor, enemy({ radioId: "Азарт" }), { turn: 2, seed: 3 });
  const intel = CR.getCapturedRadioIntel(c, netUnits, null, { turn: 3 });
  assertEqual(intel.active, true);
  assertEqual(intel.observations.length, 2, "источник захвата исключён, чужая сеть исключена");
  for (const o of intel.observations) {
    assertEqual(o.sourceType, "sigint");
    assertEqual(o.orbatKnown, true);
    assert(o.orbatAffiliation && o.callsign);
    assert(/Перехват радиосети/.test(o.chatter));
    assert(typeof o.position === "string" && /^36U/.test(o.position));
  }
  assert(!intel.observations.some((o) => o.unitId === "rf_other"));
  const plt = intel.observations.find((o) => o.unitId === "rf_plt");
  assertEqual(plt.orbatEchelonRu, "Взвод");
  assertEqual(intel.orbatDisclosures.length, 2);
});

test("интеграция с sensor_fusion: БпЛА видит БТР без ОРБАТ, ghost, новый БТР отдельно; перехват трофейной станции раскрывает ОРБАТ и связывает ghost", () => {
  let tr = SF.createContactTracker();
  tr = SF.trackContacts(tr, [{ sourceType: "uav", sourceId: "uav_1", position: at(200, 200), model: "БТР-80" }], 1);
  const ghostId = tr.tracks[0].trackId;
  assertEqual(tr.tracks[0].vehicleType, "БТР");
  assertEqual(tr.tracks[0].orbatKnown, false);
  tr = SF.trackContacts(tr, [], 2);
  assertEqual(tr.tracks[0].status, "ghost");
  tr = SF.trackContacts(tr, [{ sourceType: "uav", sourceId: "uav_1", position: at(1800, 1500), model: "БТР-80" }], 3);
  assertEqual(tr.tracks.length, 2, "без автосклейки");
  const newId = tr.tracks.find((x) => x.status === "active").trackId;

  const c = CR.captureEnemyRadio(captor, enemy({ radioId: "Motorola" }), { turn: 1, seed: 8 });
  const snapshot = J(tr);
  const intel = CR.getCapturedRadioIntel(c, netUnits, tr, { turn: 4 });
  assertEqual(J(tr), snapshot, "входной трекер не мутируется");
  assert(intel.observations.some((o) => o.confirmCorrelation === true && o.ghostTrackId === ghostId));
  const out = intel.contactTracker;
  const linked = out.tracks.find((x) => x.trackId === newId);
  assert(linked, "новый трек остаётся");
  assertEqual(linked.orbatKnown, true);
  assertEqual(linked.callsign, "Берёза-2");
  assertEqual(linked.orbatAffiliation, "3-е мотострелковое отделение 1-го взвода");
  assert(linked.correlatedGhostIds.includes(ghostId), "ghost скоррелирован");
  assert(out.retiredTracks.some((x) => x.trackId === ghostId && x.status === "retired"));
  assertEqual(J(rt(out)), J(out));
});

suite("Проверка связи командиром и блокировка");

test("стадии: unnoticed → commander_checking → compromised_suspected", () => {
  let c = CR.captureEnemyRadio(captor, enemy({ radioId: "Harris" }), { turn: 0, seed: 1 });
  c = CR.processCommanderCommsCheck(c, 0);
  assertEqual(c.compromiseStage, "unnoticed", "в ход захвата проверки нет");
  c = CR.processCommanderCommsCheck(c, 1);
  assertEqual(c.noResponseTurns, 1);
  assertEqual(c.compromiseStage, "commander_checking");
  assertEqual(c.lastCommanderCheckTurn, 1);
  c = CR.processCommanderCommsCheck(c, 2);
  assertEqual(c.noResponseTurns, 2);
  assertEqual(c.compromiseStage, "compromised_suspected");
  assert(c.logEntries.some((l) => /ответа нет/.test(l.text)));
  // интеграция с comms_ew: КП вне досягаемости — вызов не проходит, тишина не засчитывается
  let d = CR.captureEnemyRadio(captor, enemy({ radioId: "Motorola" }), { turn: 0, seed: 1 });
  d = CR.processCommanderCommsCheck(d, 1, { hq: { id: "hq", position: at(0, 90000) }, sourcePosition: at(40, 30) });
  assertEqual(d.noResponseTurns, 0);
  d = CR.processCommanderCommsCheck(d, 2, { hq: { id: "hq", position: at(1000, 0) }, sourcePosition: at(40, 30) });
  assertEqual(d.noResponseTurns, 1);
});

function killStats(model, seeds, horizon) {
  const killedBy = Array(horizon + 1).fill(0);
  let sumTurn = 0;
  const reasons = new Set();
  for (let s = 1; s <= seeds; s++) {
    let c = CR.captureEnemyRadio(captor, enemy({ radioId: model }), { turn: 0, seed: s });
    let kt = null;
    for (let t = 1; t <= horizon; t++) {
      c = CR.stepCapturedRadioTurn(c, t);
      if (c.status === "killed") { kt = t; reasons.add(c.killReason); break; }
    }
    if (kt !== null) for (let k = kt; k <= horizon; k++) killedBy[k]++;
    sumTurn += kt ?? horizon + 1;
  }
  return { rate: killedBy.map((x) => x / seeds), avg: sumTurn / seeds, reasons: [...reasons] };
}

test("вероятность блокировки растёт с числом ходов без ответа; цифровые станции блокируются быстрее аналоговых", () => {
  assertEqual(CR.killSwitchProbability("digital_remote_kill", 0), 0);
  for (const cls of ["digital_remote_kill", "digital_rekey", "analog_rekey"]) {
    for (let n = 2; n <= 8; n++) assert(CR.killSwitchProbability(cls, n) >= CR.killSwitchProbability(cls, n - 1), cls + " монотонность p");
  }
  const seeds = 50;
  const dig = killStats("Motorola", seeds, 10);
  const az = killStats("Азарт", seeds, 10);
  const ana = killStats("Акведук", seeds, 10);
  for (const st of [dig, az, ana]) {
    for (let k = 2; k <= 10; k++) assert(st.rate[k] >= st.rate[k - 1], "накопленная доля блокировок не убывает");
  }
  assert(dig.avg < ana.avg, "цифровая быстрее: " + dig.avg + " vs " + ana.avg);
  assert(az.avg < ana.avg, "Азарт быстрее Акведука");
  assert(dig.rate[3] > ana.rate[3], "к 3-му ходу цифровых заблокировано больше");
  assertEqual(J(dig.reasons), J(["remote_kill_switch"]));
  assertEqual(J(az.reasons), J(["remote_kill_switch"]));
  assertEqual(J(ana.reasons), J(["crypto_rekey"]));
});

test("после блокировки прослушка прекращается, журнал на русском", () => {
  let found = null;
  for (let s = 1; s < 200 && !found; s++) {
    for (const model of ["Harris", "Акведук"]) {
      const sim = CR.simulateCapturedRadio(CR.captureEnemyRadio(captor, enemy({ radioId: model }), { turn: 0, seed: s }), 1, 15);
      if (sim.state.status === "killed") { found = found ?? {}; found[model] = sim.state; }
    }
  }
  assert(found && found.Harris && found["Акведук"]);
  for (const [model, st] of Object.entries(found)) {
    assertEqual(st.compromiseStage, "killed");
    assert(typeof st.killedAtTurn === "number");
    assertEqual(st.killReason, model === "Harris" ? "remote_kill_switch" : "crypto_rekey");
    const intel = CR.getCapturedRadioIntel(st, netUnits, SF.createContactTracker(), { turn: st.killedAtTurn });
    assertEqual(intel.active, false);
    assertEqual(intel.observations.length, 0);
    assertEqual(intel.orbatDisclosures.length, 0);
    const last = st.logEntries[st.logEntries.length - 1].text;
    assert(model === "Harris" ? /дистанционно заблокировал/.test(last) : /сменил ключи шифрования/.test(last), last);
    assert(/прослушка/.test(last) && /прекращена/.test(last));
    const later = CR.stepCapturedRadioTurn(st, st.killedAtTurn + 1);
    assertEqual(J(later), J(st), "заблокированная станция не меняется");
  }
});


suite("Новые радиостанции РФ: arahis_rf и tyt_dmr_rf");

test("arahis_rf блокируется дистанционно быстро, tyt_dmr_rf держит прослушку дольше и меняет ключи вручную", () => {
  const a = CR.captureEnemyRadio(captor, enemy({ radioId: "arahis_rf" }), { turn: 0, seed: 5 });
  const t = CR.captureEnemyRadio(captor, enemy({ radioId: "tyt_dmr_rf" }), { turn: 0, seed: 5 });
  assert(a.ok && t.ok);
  assertEqual(a.radioModelId, "arahis_rf");
  assertEqual(t.radioModelId, "tyt_dmr_rf");
  assertEqual(a.radioClass, "digital_remote_kill");
  assertEqual(t.radioClass, "digital_rekey");
  assertEqual(CR.resolveCapturedRadioModel("Арахис").id, "arahis_rf");
  assertEqual(CR.resolveCapturedRadioModel("MD-UV390").id, "tyt_dmr_rf");
  // чтение из справочника, если модель там есть (поля профиля дополняются из резервного)
  const cat = CR.resolveCapturedRadioModel("arahis_rf", { catalog: { radios: [{ id: "arahis_rf", name: "Арахис (справочник)" }] } });
  assertEqual(cat.name, "Арахис (справочник)");
  assertEqual(cat.killProfile, "military_fast_remote_kill");
  for (let n = 1; n <= 6; n++) {
    assert(CR.killSwitchProbability(a.radioClass, n, a.killProfile) > CR.killSwitchProbability("digital_remote_kill", n), "Арахис быстрее классовой цифровой, ход " + n);
    assert(CR.killSwitchProbability(t.radioClass, n, t.killProfile) < CR.killSwitchProbability("analog_rekey", n), "TYT медленнее аналоговой, ход " + n);
  }
  const seeds = 50;
  const horizon = 20;
  const run = (model) => {
    let sum = 0, activeTurns = 0;
    const reasons = new Set();
    for (let s = 1; s <= seeds; s++) {
      let c = CR.captureEnemyRadio(captor, enemy({ radioId: model }), { turn: 0, seed: s });
      let kt = null;
      for (let turn = 1; turn <= horizon; turn++) {
        if (CR.getCapturedRadioIntel(c, netUnits, null, { turn }).active) activeTurns++;
        c = CR.stepCapturedRadioTurn(c, turn);
        if (c.status === "killed") { kt = turn; reasons.add(c.killReason); break; }
      }
      sum += kt ?? horizon + 1;
    }
    return { avg: sum / seeds, activeAvg: activeTurns / seeds, reasons: [...reasons] };
  };
  const ra = run("arahis_rf");
  const rtyt = run("tyt_dmr_rf");
  const rm = run("Motorola");
  assert(ra.avg < rm.avg, "Арахис быстрее Motorola: " + ra.avg + " vs " + rm.avg);
  assert(rtyt.avg > ra.avg + 3, "TYT заметно дольше: " + rtyt.avg + " vs " + ra.avg);
  assert(rtyt.activeAvg > ra.activeAvg, "окно прослушки TYT длиннее: " + rtyt.activeAvg + " vs " + ra.activeAvg);
  assertEqual(J(ra.reasons), J(["remote_kill_switch"]));
  assert(rtyt.reasons.length > 0 && rtyt.reasons.every((x) => x === "crypto_rekey"), J(rtyt.reasons));
  const ia = CR.getCapturedRadioIntel(a, netUnits, null, { turn: 1 });
  const it = CR.getCapturedRadioIntel(t, netUnits, null, { turn: 1 });
  assert(it.interceptEase > ia.interceptEase, "коммерческая DMR перехватывается легче");
  assertEqual(it.observations.length, 2);
  // JSON round-trip сохраняет профиль модели
  let c1 = rt(a), c2 = a;
  for (let turn = 1; turn <= 8; turn++) { c1 = CR.stepCapturedRadioTurn(rt(c1), turn); c2 = CR.stepCapturedRadioTurn(c2, turn); }
  assertEqual(J(c1), J(c2));
});

suite("Детерминизм и инварианты");

test("одинаковый seed — одинаковая хронология; JSON round-trip не меняет результат", () => {
  for (const seed of [1, 7, 42]) {
    const a = CR.simulateCapturedRadio(CR.captureEnemyRadio(captor, enemy({ radioId: "Либідь" }), { turn: 0, seed }), 1, 12, { stopWhenKilled: false });
    const b = CR.simulateCapturedRadio(CR.captureEnemyRadio(captor, enemy({ radioId: "Либідь" }), { turn: 0, seed }), 1, 12, { stopWhenKilled: false });
    assertEqual(J(a), J(b));
    // пошаговый round-trip
    let c = CR.captureEnemyRadio(captor, enemy({ radioId: "Либідь" }), { turn: 0, seed });
    let d = rt(c);
    for (let t = 1; t <= 12; t++) {
      c = CR.stepCapturedRadioTurn(c, t);
      d = CR.stepCapturedRadioTurn(rt(d), t);
      assertEqual(J(c), J(d), "round-trip на ходу " + t);
    }
  }
});

test("статические инварианты модуля", () => {
  assert(!/Math\.random\s*\(/.test(srcText), "Math.random");
  assert(!/from\s+[\"']node:/.test(srcText), "node:");
  assert(!/\b(document|window|navigator)\b/.test(srcText), "DOM");
  assert(!/\bhex|odd-q|odd-r/i.test(srcText), "гексы");
  const forbidden = String.fromCharCode(0x420, 0x41e, 0x41f);
  assert(!srcText.includes(forbidden) && !srcText.includes(forbidden.toLowerCase()), "запрещённая аббревиатура");
});

const sum = summarize();
for (const r of sum.results) console.log((r.ok ? "PASS" : "FAIL") + " [" + r.suite + "] " + r.name + (r.ok ? "" : "\n" + r.error));
console.log(sum.passed + "/" + sum.total + " PASS");
process.exit(sum.failed ? 1 : 0);
