// tests/sandbox_poligon_ui.test.mjs — экран «Полигон»: состав экрана, сохранение и загрузка настройки.
import assert from "node:assert/strict";
import * as M from "../ui/quick_battle_modal.js";
import * as Q from "../src/quick_battle.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

test("1. Экран называется «Полигон» и содержит обе стороны ЗСУ, структуры, задачи, управление, дистанцию, победу и JSON", () => {
  const html = M.buildPoligonScreenHtml(M.createPoligonUiState());
  assert.ok(html.includes("Полигон"));
  assert.ok(html.includes(Q.SANDBOX_SIDE_PROFILES.zsu.labelRu));
  assert.ok(html.includes(Q.SANDBOX_SIDE_PROFILES.rf.labelRu));
  for (const s of Q.listSandboxStructures()) assert.ok(html.includes(s.id), s.id);
  for (const t of ["Наступление", "Оборона", "Человек", "ИИ", "Вне контакта", "Выдвижение из тыла", "Уже в соприкосновении", "Сохранить настройку (JSON)", "Загрузить настройку (JSON)", "Удержание района"]) {
    assert.ok(html.includes(t), t);
  }
  assert.equal(html.includes("\u0411\u0420\u041E"), false);
});

test("2. Сохранение и загрузка настройки через экран восстанавливают все поля", () => {
  const ui = M.createPoligonUiState();
  ui.setup.seed = 4242;
  ui.setup.startDistance = "from_rear";
  ui.setup.sides.rf.structureId = "zsu_mb_bmp_2020";
  ui.setup.weather.preset = "fog";
  ui.setup.victory.maxTurns = 14;
  const json = M.exportPoligonSetupJson(ui);
  const ui2 = M.createPoligonUiState();
  M.importPoligonSetupJson(ui2, json);
  assert.deepEqual(M.poligonSetupFromUi(ui2), M.poligonSetupFromUi(ui));
});

test("3. Загрузка настройки со скриптовыми событиями отклоняется, прежняя настройка не портится", () => {
  const ui = M.createPoligonUiState();
  const before = M.poligonSetupFromUi(ui);
  const bad = { ...before, scriptedEvents: [{ turn: 2 }] };
  assert.throws(() => M.importPoligonSetupJson(ui, JSON.stringify(bad)));
  assert.deepEqual(M.poligonSetupFromUi(ui), before);
});

test("4. Пользовательский штат в списке помечен «свой» и остаётся выбранным после загрузки без поставщика", () => {
  const c = JSON.parse(JSON.stringify(Q.getSandboxStructure("zsu_tank_bn_2020")));
  c.id = "user_x";
  c.name = "Мой штат";
  try {
    Q.setCustomStructureProvider(() => [c]);
    const ui = M.createPoligonUiState(1);
    ui.setup.sides.rf.structureId = "user_x";
    assert.ok(M.buildPoligonScreenHtml(ui).includes("Мой штат (свой)"));
    const json = M.exportPoligonSetupJson(ui);
    Q.setCustomStructureProvider(null);
    const ui2 = M.createPoligonUiState(1);
    M.importPoligonSetupJson(ui2, json);
    const html = M.buildPoligonScreenHtml(ui2);
    assert.ok(html.includes("Мой штат (свой)"));
    assert.ok(/value="user_x" selected/.test(html));
  } finally {
    Q.setCustomStructureProvider(null);
  }
});

console.log(`sandbox_poligon_ui: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
