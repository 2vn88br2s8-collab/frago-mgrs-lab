// tests/fire_ui_b.test.mjs — проверки ветки feat/fire-ui-b (пункты 4–6 спецификации r14).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGameState } from "../src/turn_engine.js";
import { createFireSupportState, addBattery, stowBattery, deployBattery, setBatteryAutoDisplace, requestBatteryDisplacement, advanceFireSupportTurn, batteryThroughput } from "../src/fire_support.js";
import { listFireSupportBatteries, previewFireMission } from "../src/fire_mission_api.js";
import { buildFireMissionPanelModel, renderFireMissionPanelHtml, mountFireMissionPanel } from "../ui/fire_mission_ui.js";
import { formatRestoreMismatchRu } from "../ui/battle_terrain_ui.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const appSrc = fs.readFileSync(path.join(root, "ui/mgrs_app.js"), "utf8");
const mapSrc = fs.readFileSync(path.join(root, "ui/mgrs_map_layer.js"), "utf8");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (err) {
    failed++;
    console.log("  FAIL  " + name + " — " + (err?.message || err));
  }
}

function makeStateWithBattery() {
  const st = createGameState();
  st.fireSupport = createFireSupportState();
  addBattery(st.fireSupport, {
    id: "zsu_bty_1",
    side: "zsu",
    assetId: "mortar_120",
    nameRu: "1-я миномётная батарея (120 мм)",
    position: { lat: 50.598, lon: 30.182 },
    ammo: { he: 24, smoke: 12, illum: 4 },
  });
  return st;
}

console.log("[fire_ui_b]");

test("1. Радиальные следующие шаги (пункт 4): getItems, fire_prep, def_stealth, def_combat", () => {
  assert.ok(appSrc.includes("getItems(u, group)"), "uses getItems API from 9aa5f76");
  assert.ok(appSrc.includes("Нет доступных батарей ОВгП"), "getItems disables fire_jfs/smoke when no batteries");
  assert.ok(appSrc.includes("orient_prep") && appSrc.includes("укажите направление сектора готовности"), "fire_prep direction pick");
  assert.ok(appSrc.includes("Скрытно — укажите направление засады"), "def_stealth prompt");
  assert.ok(appSrc.includes("Бой — занять оборону"), "def_combat immediate confirm");
});

test("2. Блок «Прогноз» (пункт 5) выводит КВО, залп, дальность, два уровня риска, routeWarnings и источник/допущение", () => {
  const st = makeStateWithBattery();
  const zsu = st.units.find((u) => u.side === "zsu");
  const target = { lat: zsu.position.lat + 0.001, lon: zsu.position.lon + 0.001 };
  const batteries = listFireSupportBatteries(st, "zsu", target);
  const preview = previewFireMission(st, {
    side: "zsu",
    requesterUnitId: zsu.id,
    batteryId: batteries[0].batteryId || batteries[0].id,
    target,
    ammoType: "he",
    fireMode: "unplanned",
    task: "suppress",
  });
  // Добавим тестовое routeWarning, чтобы проверить отображение
  const prevWithRoute = {
    ...preview,
    routeWarnings: [{ unitId: zsu.id, unitName: zsu.shortName || zsu.name, distanceM: 210, level: "warning", reasonRu: "Маршрут проходит в 210 м от цели" }],
  };
  const model = buildFireMissionPanelModel({
    batteries,
    draft: { batteryId: batteries[0].batteryId || batteries[0].id, ammoType: "he", fireMode: "unplanned", task: "suppress" },
    preview: prevWithRoute,
    target,
    targetText: "36UUB0121309523",
  });
  assert.ok(Number.isFinite(model.dispersionRadiusM), "dispersionRadiusM populated");
  assert.ok(Number.isFinite(model.rangeM), "rangeM populated");
  assert.equal(model.dangerClose, true);
  assert.equal(model.routeWarnings.length, 1);
  const html = renderFireMissionPanelHtml(model);
  assert.ok(html.includes('data-fm="forecast"'), "renders forecast block");
  assert.ok(html.includes("Первый залп: ход " + model.firstSalvoTurn), "renders first salvo turn");
  assert.ok(html.includes("КВО:"), "renders dispersion");
  assert.ok(html.includes('data-fm="routeWarnings"'), "renders routeWarnings");
  assert.ok(html.includes('data-fm="source"'), "renders source/assumption details");
});

test("3. mountFireMissionPanel вызывает onPreviewChange для синхронизации колец на карте", () => {
  const st = makeStateWithBattery();
  const zsu = st.units.find((u) => u.side === "zsu");
  const target = { lat: zsu.position.lat + 0.001, lon: zsu.position.lon + 0.001 };
  let calls = 0;
  let lastPrev = null;
  const fakeContainer = { innerHTML: "", addEventListener() {}, removeEventListener() {} };
  const ctrl = mountFireMissionPanel(fakeContainer, {
    getState: () => st,
    listFireSupportBatteries,
    previewFireMission,
    submitFireMission: () => ({ ok: true }),
  }, {
    side: "zsu",
    requesterUnitId: zsu.id,
    target,
    onPreviewChange(prev) { calls++; lastPrev = prev; },
  });
  assert.ok(calls >= 1 && lastPrev && lastPrev.ok === true, "onPreviewChange invoked with preview");
  ctrl.destroy();
});

test("4. mgrs_map_layer.js рисует КВО, кольцо warningDistanceM, подсветку своих и маркер «ОВгП · ход N»", () => {
  assert.ok(mapSrc.includes("setFirePreviewOverlay"), "setFirePreviewOverlay exported");
  assert.ok(mapSrc.includes("безопасное удаление "), "safe ring label present");
  assert.ok(mapSrc.includes("КВО "), "dispersion label present");
  assert.ok(mapSrc.includes("ОВгП · ход "), "accepted mission turn label present");
  assert.ok(!mapSrc.includes("Math." + "random("), "no nondeterministic RNG in mgrs_map_layer");
});

test("5. formatRestoreMismatchRu (пункт 6): одиночные, множественные и все слои", () => {
  const r1 = formatRestoreMismatchRu({ mismatch: { relief: true } }, null);
  assert.equal(r1.noteRu, "Рельеф изменился с момента сохранения");
  assert.equal(r1.summaryRu, "Внимание: рельеф изменился");

  const r2 = formatRestoreMismatchRu({ mismatch: { roads: true } }, null);
  assert.equal(r2.noteRu, "Дороги изменились с момента сохранения");
  assert.equal(r2.summaryRu, "Внимание: дороги изменились");

  const r3 = formatRestoreMismatchRu({ mismatch: { areas: true, soil: true } }, null);
  assert.equal(r3.noteRu, "Изменились с момента сохранения: зоны местности, почвы");
  assert.equal(r3.summaryRu, "Внимание: изменились зоны местности, почвы");

  const r4 = formatRestoreMismatchRu(null, { mismatch: true });
  assert.equal(r4.noteRu, "Погода изменилась с момента сохранения");
  assert.equal(r4.summaryRu, "Внимание: погода изменилась");

  const r5 = formatRestoreMismatchRu({ mismatch: { relief: true, roads: true, areas: true, soil: true, surfaces: true } }, null);
  assert.equal(r5.noteRu, "Данные местности изменились с момента сохранения");
  assert.equal(r5.summaryRu, "Внимание: местность изменилась");

  const r6 = formatRestoreMismatchRu({ mismatch: {} }, { mismatch: false });
  assert.equal(r6.noteRu, "");
  assert.equal(r6.summaryRu, "");
});

test("6. Управление батареей: автосмена позиции, сворачивание и разворачивание с таймерами", () => {
  const st = makeStateWithBattery();
  const fsState = st.fireSupport;
  const bty = fsState.batteries[0];
  const autoOn = setBatteryAutoDisplace(st, bty.id, true, { side: "zsu" });
  assert.equal(autoOn.ok, true);
  assert.equal(autoOn.autoDisplace, true);
  assert.ok(autoOn.displaceMin > 0 && autoOn.emplaceMin > 0, "времена заданы");

  const stow = stowBattery(st, bty.id, { side: "zsu", turn: 1 });
  assert.equal(stow.ok, true);
  assert.equal(stow.posture, "stowing");
  const tpStowing = batteryThroughput(fsState.batteries[0], { state: fsState, turn: 1 });
  assert.equal(tpStowing.posture, "stowing");
  assert.equal(tpStowing.status, "displacing");

  advanceFireSupportTurn(fsState, st.units, { turn: stow.readyTurn });
  assert.equal(fsState.batteries[0].posture, "stowed");

  // Перенос свёрнутой батареи учитывает только марш и сохраняет статус stowed.
  const moved = requestBatteryDisplacement(fsState, bty.id, { lat: bty.position.lat + 0.002, lon: bty.position.lon + 0.002 }, { side: "zsu", turn: stow.readyTurn });
  assert.equal(moved.ok, true);
  assert.equal(moved.onlyMarch, true);
  assert.equal(moved.posture, "stowed");
  assert.equal(moved.lostMinutes, autoOn.marchMin);

  const dep = deployBattery(st, bty.id, { side: "zsu", turn: stow.readyTurn });
  assert.equal(dep.ok, true);
  assert.equal(dep.posture, "deploying");
  advanceFireSupportTurn(fsState, st.units, { turn: dep.readyTurn });
  assert.equal(fsState.batteries[0].posture, "deployed");

  const model = buildFireMissionPanelModel({
    batteries: [{
      id: bty.id,
      batteryId: bty.id,
      nameRu: bty.nameRu || bty.id,
      ammo: bty.ammo,
      posture: "deployed",
      autoDisplace: true,
      displaceMin: autoOn.displaceMin,
      marchMin: autoOn.marchMin,
      emplaceMin: autoOn.emplaceMin,
    }],
    draft: { batteryId: bty.id, ammoType: "he", fireMode: "unplanned", task: "suppress" },
  });
  const html = renderFireMissionPanelHtml(model);
  assert.ok(html.includes('data-fm="batteryControls"'), "блок управления батареей отрисован");
  assert.ok(html.includes('data-fm-action="toggleAutoDisplace"'), "кнопка автосмены");
  assert.ok(html.includes('data-fm-action="stowBattery"'), "кнопка свернуть");
  assert.ok(html.includes('data-fm-action="deployBattery"'), "кнопка развернуть");
  assert.ok(html.includes('data-fm-action="relocateBattery"'), "кнопка сменить позицию");
  assert.ok(html.includes("Сворачивание:") && html.includes("Разворачивание:"), "времена показаны");
});

console.log(`
[fire_ui_b] Итого: ${passed}/${passed + failed} пройдено, ${failed} провалено`);
if (failed > 0) process.exit(1);
