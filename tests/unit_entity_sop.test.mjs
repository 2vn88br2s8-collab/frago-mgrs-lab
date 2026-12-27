// Тесты пакета паритета 1: Unit Entity (5 шкал + причинные цепочки), SOP (3 правила), очередь приказов.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as UE from "../src/unit_entity.js";
import * as SOP from "../src/sop_engine.js";
import * as OQ from "../src/order_queue.js";
import * as C from "../src/comms_ew.js";
import * as M from "../src/morale.js";
import * as ENG from "../src/engineering.js";
import { offsetMeters } from "../src/mgrs.js";
import { createSoldier, inflictWound } from "../src/soldier_model.js";
import { createHistoryStore, recordTurnSnapshot, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";
import { createRng } from "../src/rng.js";

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;

function squad(id, side, pos, extra = {}) {
  const billets = ["squad_leader", "rifleman", "rifleman", "machine_gunner", "rifleman", "grenadier", "rifleman", "rifleman"];
  const soldiers = billets.map((b, i) => createSoldier({ side, id: id + "_" + i, billetId: b, seed: 11 + i, position: pos }));
  return { id, side, name: id, position: pos, soldiers, morale: 100, moraleState: "steady", suppression: 0, ...extra };
}

function wound(u, idx, severity) {
  inflictWound(u.soldiers[idx], { severity, location: "leg" });
}

function kill(s) { s.alive = false; s.kia = true; }

const reasonsText = (scale) => scale.reasons.map((r) => r.text).join(" | ");
const hasFactor = (scale, f) => scale.reasons.some((r) => r.factor === f);

// ------------------------------------------------------------------ Unit Entity
suite("Unit Entity: 5 шкал");

test("здоровое отделение: все 5 шкал 0..100 с русскими подписями", () => {
  const u = squad("zsu_1", "zsu", at(0, 0));
  const e = UE.computeUnitEntity(u, {});
  for (const id of UE.SCALE_IDS) {
    const s = e.scales[id];
    assert(s.value >= 0 && s.value <= 100, id + " вне диапазона");
    assertEqual(s.label, UE.SCALE_LABELS_RU[id]);
    assert(Array.isArray(s.reasons));
  }
  assertEqual(e.readiness.label, "Готовность");
  assertEqual(e.controllability.label, "Управляемость");
  assertEqual(e.resilience.label, "Устойчивость");
  assertEqual(e.awareness.label, "Информированность");
  assertEqual(e.signature.label, "Заметность");
  assert(e.readiness.value >= 95, "готовность здорового отделения " + e.readiness.value);
});

test("Готовность: индивидуальные ранения TCCC монотонно снижают шкалу", () => {
  const base = UE.computeReadiness(squad("a", "zsu", at(0, 0))).value;
  const vals = [base];
  for (const sev of ["light", "moderate", "severe"]) {
    const u = squad("a", "zsu", at(0, 0));
    wound(u, 1, sev); wound(u, 2, sev); wound(u, 3, sev);
    const r = UE.computeReadiness(u);
    assert(hasFactor(r, "personnel_tccc"), "нет причины personnel_tccc для " + sev);
    vals.push(r.value);
  }
  const dead = squad("a", "zsu", at(0, 0));
  for (let i = 1; i < 6; i++) kill(dead.soldiers[i]);
  vals.push(UE.computeReadiness(dead).value);
  for (let i = 1; i < vals.length; i++) assert(vals[i] < vals[i - 1], "не монотонно: " + vals.join(","));
  const r = UE.computeReadiness(dead);
  assert(/погибших/.test(reasonsText(r)), "причина должна упоминать погибших: " + reasonsText(r));
});

test("Готовность: личный БК, усталость, исправность техники", () => {
  const full = squad("a", "zsu", at(0, 0));
  const low = squad("a", "zsu", at(0, 0), { ammoPct: 15 });
  const tired = squad("a", "zsu", at(0, 0), { fatigue: 80 });
  const broken = squad("a", "zsu", at(0, 0), { vehicles: 2, vehicleIntegrityPct: 40 });
  const b = UE.computeReadiness(full).value;
  assert(UE.computeReadiness(low).value < b && hasFactor(UE.computeReadiness(low), "personal_ammo"));
  assert(UE.computeReadiness(tired).value < b && hasFactor(UE.computeReadiness(tired), "fatigue"));
  assert(UE.computeReadiness(broken).value < b && hasFactor(UE.computeReadiness(broken), "vehicle_integrity"));
  // личный БК бойцов
  const per = squad("a", "zsu", at(0, 0));
  per.soldiers.forEach((s) => { s.ammoPct = 50; });
  assert(Math.abs(UE.personalAmmoPct(per) - 50) < 0.01);
});

test("Управляемость: потеря связи (comms_ew), гибель командира, мораль, подавление", () => {
  const u = squad("zsu_1", "zsu", at(300, 0));
  const ok = UE.computeControllability(u, { commsState: { zsu_1: { status: "ok" } } });
  const deg = UE.computeControllability(u, { commsState: { zsu_1: { status: "degraded" } } });
  const lost = UE.computeControllability(u, { commsState: { zsu_1: { status: "lost" } } });
  assert(deg.value < ok.value && lost.value < deg.value, [ok.value, deg.value, lost.value].join(","));
  assert(hasFactor(lost, "comms_lost") && /потеряна/.test(reasonsText(lost)));

  const cmd = squad("zsu_1", "zsu", at(300, 0));
  kill(cmd.soldiers[0]);
  const c = UE.computeControllability(cmd, {});
  assert(c.value < ok.value && hasFactor(c, "commander_kia"), reasonsText(c));

  const seq = ["steady", "shaken", "pinned", "routed"].map((st) => UE.computeControllability(squad("m", "zsu", at(0, 0), { moraleState: st }), {}).value);
  for (let i = 1; i < seq.length; i++) assert(seq[i] < seq[i - 1], "мораль: " + seq.join(","));

  const sup = UE.computeControllability(squad("s", "zsu", at(0, 0), { suppression: 70 }), {});
  assert(sup.value < ok.value && hasFactor(sup, "suppression"));
});

test("Управляемость: реальная сеть comms_ew — далёкое отделение без связи", () => {
  const hq = { id: "zsu_hq", side: "zsu", isHq: true, name: "КП", position: at(0, 0) };
  const near = squad("zsu_near", "zsu", at(200, 0));
  const far = squad("zsu_far", "zsu", at(60000, 0));
  const net = C.evaluateCommsNetwork([hq, near, far], {}, {});
  const a = UE.computeControllability(near, { commsState: net });
  const b = UE.computeControllability(far, { commsState: net });
  const farLost = !C.canReceiveNewOrder(far, net).allowed;
  if (farLost) assert(b.value < a.value, "далёкое отделение должно быть менее управляемым: " + a.value + " vs " + b.value);
  assert(a.value >= 0 && b.value >= 0);
});

test("Устойчивость: мораль (morale.js), окоп dug_in, соседи, подавление, усталость", () => {
  const u = squad("zsu_1", "zsu", at(0, 0));
  const base = UE.computeResilience(u, {}).value;
  const shaken = squad("zsu_1", "zsu", at(0, 0));
  for (let i = 1; i < 6; i++) { wound(shaken, i, "severe"); }
  shaken.suppression = 70;
  M.updateUnitMorale(shaken, { units: [shaken], turn: 1 }, { turn: 1, underFire: true });
  const r = UE.computeResilience(shaken, {});
  assert(r.value < base, "мораль/потери должны снижать устойчивость " + r.value + " vs " + base);

  const dug = squad("zsu_1", "zsu", at(0, 0));
  dug.soldiers.forEach((s) => { s.physics.posture = "dug_in"; });
  const d = UE.computeResilience(dug, {});
  assert(d.value > base && hasFactor(d, "fortification"), reasonsText(d));

  const eng = ENG.createEngineeringState({});
  const f = UE.computeResilience(u, { fortification: { stage: "overhead_cover", overheadCover: true } });
  assert(f.value > d.value && /Перекрытая/.test(reasonsText(f)));
  assert(eng && typeof eng === "object");

  const fr = UE.computeResilience(u, { friendsNearby: 2 });
  assert(fr.value > base && hasFactor(fr, "friendly_support"));
  const tired = UE.computeResilience(squad("t", "zsu", at(0, 0), { fatigue: 90 }), {});
  assert(tired.value < base);
});

test("Информированность: связь/задержка донесений, сектор наблюдения, дым, ночь, подавление", () => {
  const u = squad("zsu_1", "zsu", at(0, 0));
  const base = UE.computeAwareness(u, {}).value;
  const lost = UE.computeAwareness(u, { commsState: { zsu_1: { status: "lost" } } });
  assert(lost.value < base && hasFactor(lost, "hq_link_lost"));
  const deg = UE.computeAwareness(u, { commsState: { zsu_1: { status: "degraded" } } });
  assert(deg.value < base && hasFactor(deg, "report_delay"));
  const sect = UE.computeAwareness(squad("zsu_1", "zsu", at(0, 0), { observationSector: { azimuthDeg: 90, widthDeg: 60 } }), {});
  assert(sect.value > base && hasFactor(sect, "observation_sector"));
  const smoke = UE.computeAwareness(u, { inSmoke: true });
  assert(smoke.value < base && hasFactor(smoke, "smoke"));
  const night = UE.computeAwareness(u, { night: true });
  assert(night.value < base && hasFactor(night, "night"));
  const nightThermal = UE.computeAwareness(u, { night: true, optics: "thermal" });
  assert(nightThermal.value > night.value);
  const sup = UE.computeAwareness(squad("zsu_1", "zsu", at(0, 0), { suppression: 60 }), {});
  assert(sup.value < base);
});

test("Заметность: скрытно/лёжа/окоп против стрельбы/штурма/техники; дым скрывает", () => {
  const stand = squad("zsu_1", "zsu", at(0, 0));
  const s0 = UE.computeSignature(stand, {}).value;
  const prone = squad("zsu_1", "zsu", at(0, 0));
  prone.soldiers.forEach((s) => { s.physics.posture = "prone"; });
  assert(UE.computeSignature(prone, {}).value < s0);
  const stealth = UE.computeSignature(prone, { maneuverMode: "stealth" });
  assert(stealth.value < UE.computeSignature(prone, {}).value && hasFactor(stealth, "maneuver_mode"));
  const firing = UE.computeSignature(stand, { firing: true });
  assert(firing.value > s0 && hasFactor(firing, "firing"));
  const assault = UE.computeSignature(stand, { maneuverMode: "assault", firing: true, radioActive: true });
  assert(assault.value > firing.value);
  const veh = UE.computeSignature(squad("v", "zsu", at(0, 0), { vehicles: 2 }), {});
  assert(veh.value > s0 && hasFactor(veh, "vehicles"));
  const smoke = UE.computeSignature(stand, { smokeDensity: 1 });
  assert(smoke.value < s0 && hasFactor(smoke, "smoke"));
});

test("причинные цепочки на русском, сумма базы и дельт согласована, вход не мутируется", () => {
  const u = squad("zsu_1", "zsu", at(0, 0), { ammoPct: 40, suppression: 30 });
  wound(u, 2, "moderate");
  const before = JSON.stringify(u);
  const e = UE.computeUnitEntity(u, { commsState: { zsu_1: { status: "degraded" } } });
  assertEqual(JSON.stringify(u), before, "вход изменён");
  for (const id of UE.SCALE_IDS) {
    const s = e.scales[id];
    for (const r of s.reasons) {
      assert(typeof r.factor === "string" && typeof r.delta === "number" && typeof r.text === "string");
      assert(/[А-Яа-яЁё]/.test(r.text), "причина не на русском: " + r.text);
    }
    const sum = s.reasons.reduce((a, r) => a + r.delta, 0);
    const expect = Math.max(0, Math.min(100, s.baseline + sum));
    assert(Math.abs(expect - s.value) <= 0.15, id + ": значение не равно базе + сумма причин");
    assert(/[А-Яа-яЁё]/.test(s.chainRu));
  }
  assert(/Готовность/.test(e.summaryRu));
});

test("снимок JSON round-trip и детерминизм по seed", () => {
  const u = squad("zsu_1", "zsu", at(0, 0));
  const snap = UE.buildUnitEntitySnapshot(u, {});
  assertEqual(JSON.stringify(JSON.parse(JSON.stringify(snap))), JSON.stringify(snap));
  const a = JSON.stringify(UE.computeUnitEntity(squad("x", "zsu", at(0, 0)), {}));
  const b = JSON.stringify(UE.computeUnitEntity(squad("x", "zsu", at(0, 0)), {}));
  assertEqual(a, b);
  const rng = createRng(5);
  assert(typeof rng.next === "function");
});

test("профили поведения: assault / ambush / defend / recon / hold", () => {
  for (const id of ["assault", "ambush", "defend", "recon", "hold"]) {
    const p = UE.getBehaviorProfile(id);
    assertEqual(p.id, id);
    assert(/[А-Яа-я]/.test(p.nameRu));
  }
  assertEqual(UE.getBehaviorProfile("defense").id, "defend");
  assertEqual(UE.getBehaviorProfile("ambush").maneuverMode, "stealth");
  const e = UE.computeUnitEntity(squad("a", "zsu", at(0, 0), { behaviorProfile: "ambush" }), {});
  assertEqual(e.profile.id, "ambush");
  const list = UE.computeUnitEntities([squad("a", "zsu", at(0, 0)), squad("b", "rf", at(10, 0))], {});
  assertEqual(list.length, 2);
});

// ------------------------------------------------------------------ SOP
suite("SOP: 3 приоритетных правила");

test("шаблоны содержат по 3 правила и примеры пользователя", () => {
  for (const id of SOP.SOP_PRESET_IDS) {
    const cfg = SOP.createSopConfig(id);
    assertEqual(cfg.rules.length, 3, id);
    assertEqual(cfg.rules.map((r) => r.priority).join(","), "1,2,3");
    for (const r of cfg.rules) assert(SOP.validateSopRule(r).ok, id + " " + r.id + " " + SOP.validateSopRule(r).errors);
    assert(SOP.validateSopConfig(cfg).ok);
  }
  const d = SOP.createSopConfig("defend").rules;
  assert(d[0].condition.type === "suppression" && d[0].condition.value === 65 && d[0].action === "withdraw_to_cover");
  assert(d[1].condition.type === "ammo" && d[1].condition.value === 20 && d[1].action === "cease_harassing_fire");
  assert(d[2].condition.type === "contact_in_sector" && d[2].action === "open_fire_in_sector");
  assert(!SOP.validateSopRule({ priority: 4, condition: { type: "always" }, action: "dig_in" }).ok);
  assert(!SOP.validateSopRule({ priority: 1, condition: { type: "unknown" }, action: "dig_in" }).ok);
});

test("пример 1: подавление > 65% → отойти в ближайшее укрытие", () => {
  const u = squad("zsu_1", "zsu", at(0, 0), { suppression: 70, behaviorProfile: "defend" });
  const d = SOP.evaluateUnitSop(u, {});
  assert(d.triggered && d.priority === 1 && d.action === "withdraw_to_cover", JSON.stringify(d.action));
  assert(/подавление 70% > 65%/.test(d.reason) && /укрытие/.test(d.reason), d.reason);
  const u2 = squad("zsu_1", "zsu", at(0, 0), { suppression: 65, behaviorProfile: "defend" });
  assert(!SOP.evaluateUnitSop(u2, {}).triggered);
});

test("пример 2: БК < 20% → прекратить беспокоящий огонь", () => {
  const u = squad("zsu_1", "zsu", at(0, 0), { ammoPct: 12, behaviorProfile: "defend" });
  const d = SOP.evaluateUnitSop(u, {});
  assert(d.triggered && d.priority === 2 && d.action === "cease_harassing_fire");
  assert(/БК 12% < 20%/.test(d.reason), d.reason);
});

test("пример 3: контакт в секторе → открыть огонь", () => {
  const u = squad("zsu_1", "zsu", at(0, 0), { behaviorProfile: "defend", facingDeg: 0 });
  const enemy = { id: "rf_1", side: "rf", position: at(0, 400) };
  const d = SOP.evaluateUnitSop(u, { contacts: [enemy] });
  assert(d.triggered && d.priority === 3 && d.action === "open_fire_in_sector", JSON.stringify(d));
  assert(/контакт в секторе/.test(d.reason) && /открыть огонь/.test(d.reason), d.reason);
  // противник позади — вне сектора 150°
  const behind = { id: "rf_2", side: "rf", position: at(0, -400) };
  const d2 = SOP.evaluateUnitSop(u, { contacts: [behind] });
  assert(d2.action !== "open_fire_in_sector" || d2.facts.rearThreat, JSON.stringify(d2.action));
});

test("приоритет: P1 перекрывает P2 и P3, P2 перекрывает P3; отброшенные объяснены", () => {
  const enemy = { id: "rf_1", side: "rf", position: at(0, 300) };
  const all = squad("zsu_1", "zsu", at(0, 0), { behaviorProfile: "defend", suppression: 80, ammoPct: 10 });
  const d = SOP.evaluateUnitSop(all, { contacts: [enemy] });
  assertEqual(d.priority, 1);
  assertEqual(d.overriddenRules.length, 2);
  assert(d.overriddenRules.every((o) => /отброшено/.test(o.whyOverridden)));
  const p23 = squad("zsu_1", "zsu", at(0, 0), { behaviorProfile: "defend", ammoPct: 10 });
  const d2 = SOP.evaluateUnitSop(p23, { contacts: [enemy] });
  assertEqual(d2.priority, 2);
  assertEqual(d2.overriddenRules.length, 1);
  assertEqual(d2.overriddenRules[0].priority, 3);
});

test("пользовательский конструктор: мораль, бронетехника, связь, потери, дистанция", () => {
  const cfg = SOP.createSopConfig("standard", { rules: [
    { priority: 1, condition: { type: "morale_state", value: ["pinned", "routed"] }, action: "pop_smoke" },
    { priority: 2, condition: { type: "enemy_armor_spotted" }, action: "request_fire_support" },
    { priority: 3, condition: { type: "comms_lost" }, action: "switch_to_stealth" },
  ] });
  const pinned = squad("a", "zsu", at(0, 0), { moraleState: "pinned", sopConfig: cfg });
  assertEqual(SOP.evaluateUnitSop(pinned, {}).action, "pop_smoke");
  const armor = squad("a", "zsu", at(0, 0), { sopConfig: cfg });
  assertEqual(SOP.evaluateUnitSop(armor, { contacts: [{ id: "t", side: "rf", type: "tank", position: at(500, 0) }] }).action, "request_fire_support");
  const lost = squad("a", "zsu", at(0, 0), { sopConfig: cfg });
  assertEqual(SOP.evaluateUnitSop(lost, { commsState: { a: { status: "lost" } } }).action, "switch_to_stealth");
  const none = squad("a", "zsu", at(0, 0), { sopConfig: cfg });
  const dn = SOP.evaluateUnitSop(none, {});
  assert(!dn.triggered && dn.action === "execute_current_order");
  const cas = SOP.createSopConfig("assault");
  const hurt = squad("h", "zsu", at(0, 0), { sopConfig: cas });
  for (let i = 0; i < 5; i++) kill(hurt.soldiers[i]);
  assertEqual(SOP.evaluateUnitSop(hurt, {}).action, "break_contact");
});

test("засада: контакт дальше 300 м — удерживать огонь; ближе — открыть", () => {
  const u = squad("zsu_1", "zsu", at(0, 0), { behaviorProfile: "ambush", facingDeg: 0 });
  const far = SOP.evaluateUnitSop(u, { contacts: [{ id: "rf", side: "rf", position: at(0, 500) }] });
  assertEqual(far.action, "hold_fire_ambush");
  const near = SOP.evaluateUnitSop(u, { contacts: [{ id: "rf", side: "rf", position: at(0, 150) }] });
  assertEqual(near.action, "open_fire_in_sector");
});

test("пакетная оценка хода, детерминизм, вход не мутируется, русский журнал", () => {
  const state = { turn: 3, units: [
    squad("zsu_1", "zsu", at(0, 0), { suppression: 90, behaviorProfile: "defend" }),
    squad("zsu_2", "zsu", at(50, 0), { ammoPct: 5, behaviorProfile: "defend" }),
    { id: "zsu_hq", side: "zsu", isHq: true },
  ] };
  const before = JSON.stringify(state);
  const r1 = SOP.evaluateSopTurn(state, {});
  const r2 = SOP.evaluateSopTurn(state, {});
  assertEqual(JSON.stringify(state), before);
  assertEqual(JSON.stringify(r1), JSON.stringify(r2));
  assertEqual(r1.decisions.length, 2);
  assertEqual(r1.turn, 3);
  for (const e of r1.logEntries) { assert(/[А-Яа-я]/.test(e.text)); assertEqual(e.category, "SOP"); }
});

// ------------------------------------------------------------------ очередь
suite("Очередь приказов");

test("on_turn: приказы выдаются по ходам", () => {
  const q = OQ.createOrderQueue();
  assert(OQ.enqueueOrder(q, { unitId: "zsu_1", order: { type: "move" }, trigger: { type: "on_turn", turn: 2 } }, { turn: 0 }).ok);
  assert(OQ.enqueueOrder(q, { unitId: "zsu_1", order: { type: "defend" }, executeTurn: 4 }, { turn: 0 }).ok);
  assertEqual(OQ.popDueOrders(q, 1).orders.length, 0);
  const t2 = OQ.popDueOrders(q, 2);
  assertEqual(t2.orders.length, 1);
  assertEqual(t2.orders[0].order.type, "move");
  assertEqual(OQ.popDueOrders(q, 3).orders.length, 0);
  assertEqual(OQ.popDueOrders(q, 4).orders.length, 1);
  assertEqual(OQ.listQueuedOrders(q).length, 0);
  assertEqual(OQ.listQueuedOrders(q, { status: "executed" }).length, 2);
});

test("триггеры: on_contact, on_zone_captured, after_previous, on_comms_restored", () => {
  const q = OQ.createOrderQueue();
  OQ.enqueueOrder(q, { id: "c1", unitId: "zsu_1", order: { type: "ambush" }, trigger: "on_contact" }, { turn: 0 });
  OQ.enqueueOrder(q, { id: "z1", unitId: "zsu_2", order: { type: "defend" }, trigger: { type: "on_zone_captured", zoneId: "kt_airport" } }, { turn: 0 });
  OQ.enqueueOrder(q, { id: "a1", unitId: "zsu_2", order: { type: "observe" }, trigger: { type: "after_previous", afterId: "z1", delayTurns: 1 } }, { turn: 0 });
  OQ.enqueueOrder(q, { id: "r1", unitId: "zsu_3", order: { type: "attack" }, trigger: "on_comms_restored" }, { turn: 0 });
  assertEqual(OQ.popDueOrders(q, 1, {}).orders.length, 0);
  const c = OQ.popDueOrders(q, 2, { contacts: ["zsu_1"] });
  assertEqual(c.orders.map((o) => o.id).join(","), "c1");
  assertEqual(OQ.popDueOrders(q, 3, { capturedZones: ["other"] }).orders.length, 0);
  const z = OQ.popDueOrders(q, 3, { capturedZones: ["kt_airport"] });
  assertEqual(z.orders.map((o) => o.id).join(","), "z1");
  assertEqual(OQ.popDueOrders(q, 3, {}).orders.length, 0);
  const a = OQ.popDueOrders(q, 4, {});
  assertEqual(a.orders.map((o) => o.id).join(","), "a1");
  // связь: потеряна на ходу 5, восстановлена на ходу 6
  assertEqual(OQ.popDueOrders(q, 5, { commsState: { zsu_3: { status: "lost" } } }).orders.length, 0);
  const r = OQ.popDueOrders(q, 6, { commsState: { zsu_3: { status: "ok" } } });
  assertEqual(r.orders.map((o) => o.id).join(","), "r1");
});

test("отмена приказа", () => {
  const q = OQ.createOrderQueue();
  OQ.enqueueOrder(q, { id: "x", unitId: "zsu_1", order: { type: "move" }, executeTurn: 2 }, { turn: 0 });
  const c = OQ.cancelQueuedOrder(q, "x", { turn: 1, reason: "изменение замысла" });
  assert(c.ok && /отменён/.test(c.reason));
  assertEqual(OQ.popDueOrders(q, 5).orders.length, 0);
  assert(!OQ.cancelQueuedOrder(q, "x").ok);
  assert(!OQ.cancelQueuedOrder(q, "missing").ok);
});

test("связь: живая постановка блокируется при lost (comms_ew), заранее спланированные исполняются", () => {
  const q = OQ.createOrderQueue();
  const pre = OQ.enqueueOrder(q, { id: "plan", unitId: "zsu_1", order: { type: "defend" }, executeTurn: 3, planned: true }, { turn: 0, commsState: { zsu_1: { status: "lost" } } });
  assert(pre.ok, "плановый приказ должен ставиться заранее");
  const live = OQ.enqueueOrder(q, { id: "live", unitId: "zsu_1", order: { type: "attack" }, executeTurn: 3 }, { turn: 2, commsState: { zsu_1: { status: "lost" } } });
  assert(!live.ok && live.blocked, "живая постановка при потере связи должна блокироваться");
  assert(/связь/.test(live.logEntries[0].text));
  const okLive = OQ.enqueueOrder(q, { id: "live2", unitId: "zsu_2", order: { type: "attack" }, executeTurn: 3 }, { turn: 2, commsState: { zsu_2: { status: "degraded" } } });
  assert(okLive.ok);
  const due = OQ.popDueOrders(q, 3, { commsState: { zsu_1: { status: "lost" }, zsu_2: { status: "ok" } } });
  const ids = due.orders.map((o) => o.id).sort().join(",");
  assertEqual(ids, "live2,plan");
  const plan = due.orders.find((o) => o.id === "plan");
  assert(plan.executedLocally, "плановый приказ исполнен локально без связи");
  assert(due.logEntries.some((l) => /локально/.test(l.text)));
});

test("JSON round-trip и совместимость с save_history", () => {
  const q = OQ.createOrderQueue();
  OQ.enqueueOrder(q, { id: "s1", unitId: "zsu_1", order: { type: "move", to: at(100, 0) }, executeTurn: 2 }, { turn: 0 });
  OQ.enqueueOrder(q, { id: "s2", unitId: "zsu_1", order: { type: "defend" }, trigger: { type: "after_previous", afterId: "s1" } }, { turn: 0 });
  const rt = OQ.deserializeOrderQueue(OQ.serializeOrderQueue(q));
  assertEqual(JSON.stringify(rt), JSON.stringify(q));

  const state = { turn: 1, units: [squad("zsu_1", "zsu", at(0, 0))], orderQueue: q };
  const store = createHistoryStore(state, {});
  recordTurnSnapshot(store, state, "ход 1");
  const json = exportSaveJson(store);
  const loaded = importSaveJson(json);
  const back = rewindToTurn(loaded, 1);
  const restoredState = back.state ?? back;
  const q2 = OQ.deserializeOrderQueue(restoredState.orderQueue);
  assertEqual(JSON.stringify(q2.orders), JSON.stringify(q.orders));
  const d1 = OQ.popDueOrders(q, 2, {});
  const d2 = OQ.popDueOrders(q2, 2, {});
  assertEqual(JSON.stringify(d1.orders), JSON.stringify(d2.orders));
  assertEqual(d1.orders.length, 2, "after_previous в тот же ход после выполнения предыдущего");
});

// ------------------------------------------------------------------ статистика и инварианты
suite("Статистика и инварианты");

test("монотонная деградация готовности при нарастающих потерях", () => {
  let prev = Infinity;
  for (let k = 0; k <= 8; k++) {
    const u = squad("a", "zsu", at(0, 0));
    for (let i = 0; i < k; i++) kill(u.soldiers[i]);
    const v = UE.computeReadiness(u).value;
    assert(v <= prev, "k=" + k);
    prev = v;
  }
});

test("многоseed детерминизм: одинаковые seed дают одинаковые отделения и шкалы", () => {
  for (const seed of [1, 2, 3, 7, 42]) {
    const mk = () => {
      const soldiers = ["squad_leader", "rifleman", "machine_gunner"].map((b, i) => createSoldier({ side: "zsu", id: "s" + seed + "_" + i, billetId: b, seed: seed + i, position: ANCHOR }));
      return { id: "u" + seed, side: "zsu", position: ANCHOR, soldiers, morale: 80 };
    };
    assertEqual(JSON.stringify(UE.computeUnitEntity(mk(), {})), JSON.stringify(UE.computeUnitEntity(mk(), {})));
  }
});

test("0 Math.random, 0 запрещённой аббревиатуры, без DOM", () => {
  const files = ["../src/unit_entity.js", "../src/sop_engine.js", "../src/order_queue.js", "./unit_entity_sop.test.mjs"];
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\s*\.\s*random\s*\(/.test(src), f + " Math.random");
    assert(!src.includes(forbidden), f + " запрещённая аббревиатура");
    if (f.includes("/src/")) assert(!/\b(document|window|navigator)\s*\./.test(src), f + " DOM");
  }
});

const { results, passed, failed, total } = summarize();
for (const r of results) console.log((r.ok ? "PASS" : "FAIL") + " [" + r.suite + "] " + r.name + (r.ok ? "" : "\n" + r.error));
console.log(passed + "/" + total + " PASS, " + failed + " FAIL");
if (failed) process.exitCode = 1;
