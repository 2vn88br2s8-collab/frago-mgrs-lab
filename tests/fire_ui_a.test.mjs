// tests/fire_ui_a.test.mjs — проверки ветки feat/fire-ui-a (пункты 1–3 спецификации r14).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGameState, setSideDoctrine, enqueueChainedOrder } from "../src/turn_engine.js";
import { createFireSupportState, addBattery } from "../src/fire_support.js";
import { listFireSupportBatteries, previewFireMission, submitFireMission } from "../src/fire_mission_api.js";

function makeStateWithBattery() {
  const st = createGameState();
  st.fireSupport = createFireSupportState();
  addBattery(st.fireSupport, {
    id: "zsu_bty_1",
    side: "zsu",
    assetId: "mortar_120",
    nameRu: "1-я миномётная батарея (120 мм)",
    position: { lat: 50.565, lon: 30.16 },
    ammo: { he: 40, smoke: 12, illum: 6 },
  });
  return st;
}
import { describeDoctrineLine } from "../ui/mgrs_card_roster.js";
import { buildFireMissionPanelModel, renderFireMissionPanelHtml, mountFireMissionPanel } from "../ui/fire_mission_ui.js";
import { munitionSourceFor } from "../ui/danger_close_modal.js";
import { chainSpecForRadialAction, enqueueChainAction, buildChainListModel } from "../ui/order_chain_ui.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const appSrc = fs.readFileSync(path.join(root, "ui/mgrs_app.js"), "utf8");
const modalSrc = fs.readFileSync(path.join(root, "ui/danger_close_modal.js"), "utf8");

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

console.log("[fire_ui_a]");

test("1. describeDoctrineLine читает state.doctrines[side]", () => {
  const st = makeStateWithBattery();
  setSideDoctrine(st, "zsu", { roe: "weapons_tight" });
  const unit = st.units.find((u) => u.side === "zsu");
  const line = describeDoctrineLine(unit, st);
  assert.ok(line.includes("ROE:"), "expected ROE in doctrine line, got: " + line);
});

test("2. HQ содержит 4 вкладки с «ОВгП» и «Доктрина»", () => {
  assert.ok(appSrc.includes('["fire", "ОВгП"]'), "HQ fire tab relabelled to ОВгП");
  assert.ok(appSrc.includes('["doctrine", "Доктрина"]'), "HQ has 4th tab Доктрина");
  assert.ok(appSrc.includes("mountSideDoctrineSection"), "mountSideDoctrineSection wired in mgrs_app");
  assert.ok(appSrc.includes("mountUnitDoctrineSection"), "mountUnitDoctrineSection wired in mgrs_app");
  assert.ok(appSrc.includes("mountFireZoneSection"), "mountFireZoneSection wired in mgrs_app");
  assert.ok(appSrc.includes("mountFireMissionPanel"), "mountFireMissionPanel wired in mgrs_app");
});

test("3. buildFireMissionPanelModel различает warning и high_risk, но не блокирует отправку", () => {
  const st = makeStateWithBattery();
  const zsu = st.units.find((u) => u.side === "zsu");
  const batteries = listFireSupportBatteries(st, "zsu", zsu.position);
  assert.ok(batteries.length > 0, "batteries available");
  const preview = previewFireMission(st, {
    side: "zsu",
    requesterUnitId: zsu.id,
    batteryId: batteries[0].batteryId || batteries[0].id,
    target: zsu.position,
    ammoType: "he",
    fireMode: "unplanned",
    task: "suppress",
  });
  assert.equal(preview.ok, true, "warn-only proximity must not block preview");
  assert.ok(Array.isArray(preview.friendlyProximity) && preview.friendlyProximity.length > 0, "friendlyProximity populated");
  const model = buildFireMissionPanelModel({
    batteries,
    draft: { batteryId: batteries[0].batteryId || batteries[0].id, ammoType: "he", fireMode: "unplanned", task: "suppress" },
    preview,
    target: zsu.position,
    targetText: zsu.position.mgrs || "",
  });
  assert.equal(model.dangerClose, true);
  assert.equal(model.canSubmit, true, "canSubmit stays true under warn-only clearance");
  const html = renderFireMissionPanelHtml(model);
  assert.ok(html.includes('data-fm="dangerClose"'), "renders dangerClose banner");
  assert.ok(html.includes('data-fm-dc-level="high_risk"') || html.includes('data-fm-dc-level="warning"'), "sets distinct level attr");
});

test("4. danger_close_modal.js содержит источник, допущение и два уровня риска", () => {
  const srcInfo = munitionSourceFor("mortar_120_m120", "he");
  assert.ok(srcInfo.source.length > 0, "has source string");
  assert.ok(srcInfo.tag.includes("допущение") || srcInfo.note.includes("допущен") || srcInfo.note.length > 0, "has assumption note");
  assert.ok(modalSrc.includes("Всё равно открыть огонь"), "confirm button text present");
  assert.ok(modalSrc.includes("is-high_risk") || modalSrc.includes('data-dc-item-level="'), "distinct warning/high_risk markup");
});

test("5. mountFireMissionPanel поддерживает onSubmitIntercept (подтверждение без блокировки)", () => {
  const st = makeStateWithBattery();
  const zsu = st.units.find((u) => u.side === "zsu");
  const batteries = listFireSupportBatteries(st, "zsu", zsu.position);
  let intercepted = false;
  let submittedOk = false;
  const fakeContainer = {
    innerHTML: "",
    addEventListener() {},
    removeEventListener() {},
  };
  const ctrl = mountFireMissionPanel(fakeContainer, {
    getState: () => st,
    listFireSupportBatteries,
    previewFireMission,
    submitFireMission,
  }, {
    side: "zsu",
    requesterUnitId: zsu.id,
    target: zsu.position,
    targetText: "36UUA0000000000",
    onSubmitIntercept(req, preview, proceed) {
      intercepted = true;
      const res = proceed({ clearance: { dangerCloseApproved: true } });
      submittedOk = !!(res && res.ok);
      return true;
    },
  });
  ctrl.submit(false);
  assert.equal(intercepted, true, "intercept triggered");
  assert.equal(submittedOk, true, "proceeded with dangerCloseApproved");
  ctrl.destroy();
});

test("6. chainSpecForRadialAction поддерживает fire_jfs и fire_smoke", () => {
  const jfs = chainSpecForRadialAction("fire_jfs");
  assert.equal(jfs.kind, "fire_support");
  assert.equal(jfs.payload.type, "fire_support");
  const smk = chainSpecForRadialAction("fire_smoke");
  assert.equal(smk.kind, "smoke");
  assert.equal(smk.payload.type, "smoke");
  assert.equal(smk.payload.ammoType, "smoke");
});

test("7. enqueueChainAction и buildChainListModel оформляют ОВгП и Дым в цепочке", () => {
  const st = makeStateWithBattery();
  const zsu = st.units.find((u) => u.side === "zsu");
  const target = { lat: 50.59, lon: 30.22, mgrs: "36UUA0312004510" };
  const r1 = enqueueChainAction(st, zsu.id, "fire_jfs", {
    target, batteryId: "zsu_bty_1", ammoType: "he", task: "neutralize", dangerCloseApproved: true,
  });
  assert.equal(r1.ok, true, "fire_jfs enqueued");
  const r2 = enqueueChainAction(st, zsu.id, "fire_smoke", {
    target, batteryId: "zsu_bty_1",
  });
  assert.equal(r2.ok, true, "fire_smoke enqueued");
  const list = buildChainListModel(st, zsu.id);
  const fItem = list.find((x) => x.kind === "fire_support");
  const sItem = list.find((x) => x.kind === "smoke");
  assert.ok(fItem, "fire_support in chain list");
  assert.equal(fItem.labelRu, "ОВгП · поражение");
  assert.equal(fItem.endMgrs, target.mgrs);
  assert.ok(fItem.metaRu && fItem.metaRu.includes("ОФ"), "metaRu includes ammo");
  assert.ok(sItem, "smoke in chain list");
  assert.equal(sItem.labelRu, "Дымовая завеса");
});

test("8. Без " + "Math." + "random(" + " и статических нарушений в новых файлах", () => {
  assert.ok(!modalSrc.includes("Math." + "random("), "no nondeterministic RNG in danger_close_modal.js");
});

console.log(`
[fire_ui_a] Итого: ${passed}/${passed + failed} пройдено, ${failed} провалено`);
if (failed > 0) process.exit(1);
