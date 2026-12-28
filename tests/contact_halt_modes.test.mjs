import test from "node:test";
import assert from "node:assert/strict";

import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { distanceMeters, offsetMeters, describePosition } from "../src/mgrs.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function makeSquad(side, pos, seed, idPrefix, ammo = 300) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(pos).mgrs, seed });
  return p.soldiers.filter((x) => x.squadId === "sq1").slice(0, 4).map((s, idx) => ({
    ...s,
    id: idPrefix + "_" + (idx + 1),
    position: { ...pos },
    combat: { ...(s.combat || {}), weapon: "ak74", ammo: { ak74: ammo } },
  }));
}

function setupMeeting(mode, extraUnit = {}, routeOpts = {}) {
  const startZ = { ...ANCHOR };
  const enemyPos = offsetMeters(ANCHOR, 1000, 0);
  const destZ = offsetMeters(ANCHOR, 1200, 0);
  const st = TE.createGameState({
    seed: 601,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: startZ, soldiers: makeSquad("zsu", startZ, 21, "z1"), maneuverMode: mode, ...extraUnit },
      { id: "r1", name: "РФ-1", side: "rf", position: enemyPos, soldiers: makeSquad("rf", enemyPos, 22, "r1"), maneuverMode: "contact", holdFire: true },
    ],
  });
  const res = TE.setUnitRoute(st, "z1", [destZ], { maneuverMode: mode, ...routeOpts });
  assert.equal(res.ok, true, res.error);
  return { st, startZ, enemyPos, destZ };
}

test("1. Режим contact: останавливается на контакте, сохраняет маршрут, стоит пока контакт жив и продолжает после снятия контакта", () => {
  const { st, startZ } = setupMeeting("contact");
  const z1 = st.units[0];
  const r1 = st.units[1];

  // Ставим звено цепочки после маршрута, чтобы проверить, что сохранённый маршрут не ломает очередь
  const q = TE.enqueueChainedOrder(st, "z1", { type: "defend", tacticalAction: "defend" });
  assert.equal(q.ok, true);

  TE.resolveTurn(st, { subStepMin: 0.5 });
  const moved1 = distanceMeters(startZ, z1.position);
  assert.ok(z1.contactHalt, "contact останавливается при встречном контакте");
  assert.ok(z1.haltedBySop, "причина остановки в haltedBySop");
  assert.ok(z1.route !== null, "маршрут сохранён при остановке");
  assert.ok(moved1 > 10 && moved1 < 500, "пройдена только часть маршрута до точки контакта: " + moved1);
  // Очередь ждёт завершения маршрута
  assert.notEqual(z1.tacticalAction, "defend", "следующее звено цепочки ждёт завершения маршрута");

  // На следующем ходе контакт жив -> отряд стоит на месте
  const posAfter1 = { ...z1.position };
  TE.resolveTurn(st, { subStepMin: 0.5 });
  assert.ok(distanceMeters(posAfter1, z1.position) < 1, "на 2-м ходе contact остаётся на месте при живом контакте");
  assert.ok(z1.route !== null, "маршрут всё ещё сохранён");

  // Убираем контакт (противник уничтожен) -> отряд возобновляет сохранённый маршрут
  for (const s of r1.soldiers) { s.alive = false; s.statuses = { ...(s.statuses || {}), woundLevel: "kia", casualtyStatus: "dead" }; }
  TE.resolveTurn(st, { subStepMin: 0.5 });
  const movedAfterClear = distanceMeters(posAfter1, z1.position);
  assert.ok(movedAfterClear > 50, "после исчезновения контакта маршрут возобновлён: " + movedAfterClear);
});

test("2. Режим fast (breakthrough по умолчанию): не останавливается на контакте, продолжает маршрут", () => {
  const { st, startZ } = setupMeeting("fast");
  const z1 = st.units[0];
  assert.equal(z1.route.marchContactReaction, "breakthrough");
  assert.equal(TE.getUnitCombatStatus(st, "z1").marchContactReaction, "breakthrough");

  TE.resolveTurn(st, { subStepMin: 0.5 });
  assert.equal(z1.contactHalt, null, "марш breakthrough не останавливается на контакте");
  const moved = distanceMeters(startZ, z1.position);
  assert.ok(moved > 500, "марш breakthrough прошёл дальше точки обнаружения: " + moved);
});

test("3. Режим fast (engage): останавливается на контакте, вступает в бой, сохраняет маршрут и стоит пока контакт жив", () => {
  const { st, startZ } = setupMeeting("fast", {}, { marchContactReaction: "engage" });
  const z1 = st.units[0];
  assert.equal(z1.route.marchContactReaction, "engage");
  assert.equal(TE.getUnitCombatStatus(st, "z1").marchContactReaction, "engage");

  // Проверяем сериализацию сохранения
  const snap = TE.serializeGameState(st);
  assert.equal(snap.units[0].route.marchContactReaction, "engage");

  TE.resolveTurn(st, { subStepMin: 0.5 });
  const moved1 = distanceMeters(startZ, z1.position);
  assert.ok(z1.contactHalt, "марш engage останавливается в точке контакта");
  assert.ok(z1.haltedBySop, "причина остановки в haltedBySop");
  assert.ok(z1.route !== null, "маршрут сохранён");
  assert.ok(moved1 > 10 && moved1 < 500, "пройдена только часть маршрута: " + moved1);

  const pos1 = { ...z1.position };
  TE.resolveTurn(st, { subStepMin: 0.5 });
  assert.ok(distanceMeters(pos1, z1.position) < 1, "марш engage остаётся на месте на следующем ходе, пока контакт жив");
});

test("4. setMarchContactReaction и прохождение marchContactReaction через order_queue", () => {
  const startZ = { ...ANCHOR };
  const wp1 = offsetMeters(ANCHOR, 200, 0);
  const wp2 = offsetMeters(ANCHOR, 400, 0);
  const st = TE.createGameState({
    seed: 604,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: startZ, soldiers: makeSquad("zsu", startZ, 25, "z1"), maneuverMode: "fast" },
    ],
  });
  TE.setUnitRoute(st, "z1", [wp1], { maneuverMode: "fast" });
  assert.equal(st.units[0].route.marchContactReaction, "breakthrough");
  assert.equal(TE.setMarchContactReaction(st, "z1", "engage").ok, true);
  assert.equal(st.units[0].route.marchContactReaction, "engage");
  assert.equal(TE.getUnitCombatStatus(st, "z1").marchContactReaction, "engage");

  const q = TE.enqueueChainedOrder(st, "z1", { type: "move", maneuverMode: "fast", marchContactReaction: "breakthrough", waypoints: [wp2] });
  assert.equal(q.ok, true);
  // Завершаем первый короткий маршрут
  TE.resolveTurn(st);
  // На следующем ходе активируется звено цепочки с breakthrough
  TE.resolveTurn(st);
  assert.equal(st.units[0].marchContactReaction, "breakthrough");
});

test("5. Режим assault: не останавливается на контакте, продолжает сближение И ведёт огонь", () => {
  const startZ = { ...ANCHOR };
  const enemyPos = offsetMeters(ANCHOR, 600, 0);
  const destZ = offsetMeters(ANCHOR, 550, 0);
  const st = TE.createGameState({
    seed: 605,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-Штурм", side: "zsu", position: startZ, soldiers: makeSquad("zsu", startZ, 26, "z1"), maneuverMode: "assault" },
      { id: "r1", name: "РФ-1", side: "rf", position: enemyPos, soldiers: makeSquad("rf", enemyPos, 27, "r1"), maneuverMode: "contact", holdFire: true },
    ],
  });
  TE.setUnitRoute(st, "z1", [destZ], { maneuverMode: "assault" });
  assert.equal(TE.getUnitCombatStatus(st, "z1").marchContactReaction, null);

  const rep = TE.resolveTurn(st, { subStepMin: 0.5 });
  const z1 = st.units[0];
  assert.equal(z1.contactHalt, null, "штурм не останавливается на контакте");
  const moved = distanceMeters(startZ, z1.position);
  assert.ok(moved > 300, "штурм продолжил сближение: " + moved);
  assert.ok(rep.engagements.some((e) => e.attackerId === "z1" && e.shots > 0), "штурм вёл огонь по противнику");
});

test("6. Режим stealth: не останавливается при свежем контакте (haltOnContact: false)", () => {
  const { st, startZ } = setupMeeting("stealth");
  const z1 = st.units[0];
  TE.resolveTurn(st, { subStepMin: 0.5 });
  assert.equal(z1.contactHalt, null, "stealth не останавливается при контакте");
  assert.ok(distanceMeters(startZ, z1.position) > 100, "stealth продолжает движение");
});

test("7. Режим withdraw: не останавливается при свежем контакте (haltOnContact: false)", () => {
  const { st, startZ } = setupMeeting("withdraw");
  const z1 = st.units[0];
  TE.resolveTurn(st, { subStepMin: 0.5 });
  assert.equal(z1.contactHalt, null, "withdraw не останавливается при контакте");
  assert.ok(distanceMeters(startZ, z1.position) > 100, "withdraw продолжает отход");
});

test("8. Явное переопределение unit.haltOnContact перекрывает режим движения", () => {
  const { st: stFastHalt } = setupMeeting("fast", { haltOnContact: true });
  TE.resolveTurn(stFastHalt, { subStepMin: 0.5 });
  assert.ok(stFastHalt.units[0].contactHalt, "unit.haltOnContact = true останавливает даже fast");

  const { st: stContactNoHalt } = setupMeeting("contact", { haltOnContact: false });
  TE.resolveTurn(stContactNoHalt, { subStepMin: 0.5 });
  assert.equal(stContactNoHalt.units[0].contactHalt, null, "unit.haltOnContact = false отменяет остановку у contact");
});
