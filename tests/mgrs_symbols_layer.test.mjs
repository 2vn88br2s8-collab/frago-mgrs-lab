// tests/mgrs_symbols_layer.test.mjs — Автономный тест векторного слоя знаков APP-6D на 2D-карте MGRS.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import {
  SYMBOLS_LAYER_CONTRACT_VERSION,
  renderSymbols,
  hitTestSymbols,
  clearSymbolCache,
  getSymbolCacheStats,
  computeSoldierFormationLayout,
  buildUnitSymbolDescriptor,
} from "../ui/mgrs_symbols_layer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function createMockCtx() {
  const ops = [];
  const texts = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    save() { ops.push("save"); },
    restore() { ops.push("restore"); },
    beginPath() { ops.push("beginPath"); },
    closePath() { ops.push("closePath"); },
    moveTo(x, y) { ops.push(["moveTo", x, y]); },
    lineTo(x, y) { ops.push(["lineTo", x, y]); },
    arc(x, y, r) { ops.push(["arc", x, y, r]); },
    ellipse(x, y, rx, ry) { ops.push(["ellipse", x, y, rx, ry]); },
    rect(x, y, w, h) { ops.push(["rect", x, y, w, h]); },
    roundRect(x, y, w, h) { ops.push(["roundRect", x, y, w, h]); },
    fill() { ops.push("fill"); },
    stroke() { ops.push("stroke"); },
    fillRect(x, y, w, h) { ops.push(["fillRect", x, y, w, h]); },
    translate(x, y) { ops.push(["translate", x, y]); },
    rotate(a) { ops.push(["rotate", a]); },
    setLineDash(d) { ops.push(["setLineDash", d]); },
    measureText(s) { return { width: String(s).length * 6.5 }; },
    fillText(s, x, y) { texts.push(String(s)); ops.push(["fillText", String(s), x, y]); },
    drawImage(img, x, y, w, h) { ops.push(["drawImage", x, y, w, h]); },
  };
  return { ctx, ops, texts };
}

function makeViewport(zoom = 14, dpr = 2) {
  return {
    zoom,
    dpr,
    width: 800,
    height: 600,
    worldToScreen(lat, lon) {
      return {
        x: 400 + (lon - 30.2) * 40000,
        y: 300 - (lat - 50.6) * 40000,
      };
    },
  };
}

function sampleSoldiers() {
  return [
    { id: "s1", name: "Иваненко Пётр", billetId: "squad_leader", currentWeapon: "ak74", alive: true },
    { id: "s2", name: "Сидоренко Олег", billetId: "machine_gunner", currentWeapon: "pkm", alive: true },
    { id: "s3", name: "Коваленко Игорь", billetId: "grenadier", currentWeapon: "rpg7", alive: true, medical: { worstWound: "light" } },
    { id: "s4", name: "Бондаренко Тарас", billetId: "assistant_grenadier", currentWeapon: "ak74", alive: true },
    { id: "s5", name: "Мельник Денис", billetId: "marksman", currentWeapon: "svd", alive: true },
    { id: "s6", name: "Шевченко Андрей", billetId: "rifleman", currentWeapon: "ak74", alive: true },
    { id: "s7", name: "Ткаченко Роман", billetId: "rifleman", currentWeapon: "gp25", alive: true },
    { id: "s8", name: "Кравченко Макс", billetId: "medic", isPlatoonMedic: true, currentWeapon: "ak74", alive: true },
  ];
}

export function run() {
  suite("mgrs_symbols_layer");

  test("контракт SYMBOLS_LAYER_CONTRACT_VERSION === 1.0.0 и экспорты", () => {
    assertEqual(SYMBOLS_LAYER_CONTRACT_VERSION, "1.0.0", "contract version");
    assertEqual(typeof renderSymbols, "function", "renderSymbols");
    assertEqual(typeof hitTestSymbols, "function", "hitTestSymbols");
  });

  test("рендер подразделений и всех видов техники (t_72b, bmp_2, btr_80, ural_4320, d30) на zoom=13 + кэш SVG", () => {
    clearSymbolCache();
    const { ctx, ops } = createMockCtx();
    const vp = makeViewport(13, 2);
    const units = [
      { id: "u_zsu", name: "1-е отд.", side: "zsu", unitClass: "mechanized", echelon: "squad", position: { lat: 50.6, lon: 30.2 }, soldiers: sampleSoldiers() },
      { id: "u_rf", name: "1-я РФ", side: "rf", unitClass: "infantry", echelon: "squad", position: { lat: 50.602, lon: 30.202 }, soldiers: sampleSoldiers().slice(0, 4) },
      { id: "v_tank", shortName: "Т-72Б", side: "rf", kind: "vehicle", profileId: "t_72b", position: { lat: 50.601, lon: 30.204 } },
      { id: "v_bmp", shortName: "БМП-2", side: "zsu", kind: "vehicle", profileId: "bmp_2", position: { lat: 50.599, lon: 30.198 } },
      { id: "v_btr", shortName: "БТР-80", side: "zsu", kind: "vehicle", profileId: "btr_80", position: { lat: 50.598, lon: 30.201 } },
      { id: "v_ural", shortName: "Урал-4320", side: "zsu", kind: "vehicle", profileId: "ural_4320", position: { lat: 50.597, lon: 30.199 } },
      { id: "v_d30", shortName: "Д-30", side: "zsu", kind: "vehicle", profileId: "d30", position: { lat: 50.596, lon: 30.203 } },
    ];

    renderSymbols(ctx, units, vp, { selectedUnitId: "u_zsu" });
    assert(ops.length > 50, "должны быть отрисованы все знаки на canvas");

    const stats1 = getSymbolCacheStats();
    assertEqual(stats1.size, 7, "все 7 уникальных знаков должны попасть в SVG-кэш");
    assertEqual(stats1.misses, 7, "misses after first frame");

    renderSymbols(ctx, units, vp, { selectedUnitId: "u_zsu" });
    const stats2 = getSymbolCacheStats();
    assertEqual(stats2.misses, 7, "повторный рендер не должен пересобирать SVG");
    assertEqual(stats2.hits, 7, "все 7 знаков должны быть взяты из кэша");

    for (const v of units.slice(2)) {
      const desc = buildUnitSymbolDescriptor(v, { pixelSize: 64 });
      const svg = desc.buildSvg();
      assert(svg.startsWith("<svg ") && svg.includes("</svg>"), "SVG техники валиден: " + v.profileId);
    }
  });

  test("раскрытие бойцов в составе отделения (ОШС) на zoom=17: оборона, наступление, расположение на месте — без имён и перекрытий", () => {
    clearSymbolCache();
    const { ctx, ops, texts } = createMockCtx();
    const vp = makeViewport(17, 2);
    const soldiers = sampleSoldiers();
    const unit = {
      id: "zsu_1sq",
      shortName: "1-е отд.",
      side: "zsu",
      position: { lat: 50.6, lon: 30.2 },
      tacticalAction: "defend",
      sectorBearingDeg: 45,
      soldiers,
    };

    renderSymbols(ctx, [unit], vp, { selectedUnitId: "zsu_1sq", showIndividualSoldiers: true });

    for (const sObj of soldiers) {
      for (const drawn of texts) {
        assert(!drawn.includes(sObj.name), "имя бойца не должно рисоваться на карте: " + sObj.name);
      }
    }

    const ellipses = ops.filter((o) => Array.isArray(o) && o[0] === "ellipse");
    assert(ellipses.length >= 1, "должен рисоваться контур позиции отделения, объединяющий бойцов");

    const defLayout = computeSoldierFormationLayout(soldiers, 400, 300, { posture: "defense", bearingDeg: 90, minSpacingPx: 24 });
    const offLayout = computeSoldierFormationLayout(soldiers, 400, 300, { posture: "offense", bearingDeg: 90, minSpacingPx: 24 });
    const stgLayout = computeSoldierFormationLayout(soldiers, 400, 300, { posture: "staging", bearingDeg: 90, minSpacingPx: 24 });

    for (const [label, layout] of [["defense", defLayout], ["offense", offLayout], ["staging", stgLayout]]) {
      assertEqual(layout.length, soldiers.length, label + ": количество позиций");
      for (let i = 0; i < layout.length; i++) {
        const dAnchor = Math.hypot(layout[i].x - 400, layout[i].y - 300);
        assert(dAnchor >= 22, label + ": боец не должен наезжать на знак отделения (d=" + dAnchor.toFixed(1) + ")");
        for (let j = i + 1; j < layout.length; j++) {
          const d = Math.hypot(layout[i].x - layout[j].x, layout[i].y - layout[j].y);
          assert(d >= 20, label + ": бойцы не должны перекрываться (d=" + d.toFixed(1) + ")");
        }
      }
    }

    const diff = (a, b) => a.reduce((acc, p, i) => acc + Math.hypot(p.x - b[i].x, p.y - b[i].y), 0);
    assert(diff(defLayout, offLayout) > 40, "оборона и наступление должны различаться");
    assert(diff(defLayout, stgLayout) > 40, "оборона и расположение на месте должны различаться");
    assert(diff(offLayout, stgLayout) > 40, "наступление и расположение на месте должны различаться");
  });

  test("тактические действия (attack_by_fire, ambush с направлением сектора, recon по границам сектора, withdraw)", () => {
    clearSymbolCache();
    const { ctx, ops } = createMockCtx();
    const vp = makeViewport(14, 2);
    const units = [
      { id: "u1", shortName: "Атака огн.", side: "zsu", position: { lat: 50.6, lon: 30.2 }, tacticalAction: "attack_by_fire", sectorBearingDeg: 90 },
      { id: "u2", shortName: "Засада", side: "zsu", position: { lat: 50.602, lon: 30.201 }, tacticalAction: "ambush", sectorBearingDeg: 135, sectorWidthDeg: 50 },
      {
        id: "u3",
        shortName: "Наблюдение",
        side: "zsu",
        position: { lat: 50.598, lon: 30.201 },
        observationSector: { bearingDeg: 45, widthDeg: 60, rangePx: 80 },
      },
      { id: "u4", shortName: "Отход", side: "rf", position: { lat: 50.601, lon: 30.205 }, tacticalAction: "withdraw", sectorBearingDeg: 270 },
    ];

    renderSymbols(ctx, units, vp);
    assert(ops.length > 60, "все действия и сектора должны отрисоваться без ошибок");

    const stats = getSymbolCacheStats();
    assertEqual(stats.size, 7, "2 уникальных знака юнитов (zsu+rf) + 5 знаков действий (attack_by_fire, ambush, 2x recon, withdraw)");
    assert(stats.hits >= 2, "одинаковые рамки дружественных юнитов должны переиспользоваться из кэша");
  });

  test("подсветка выбранного юнита и индикатор подавления (0..1 и 0..100)", () => {
    const { ctx, ops } = createMockCtx();
    const vp = makeViewport(14, 1);
    const units = [
      { id: "u_sel", shortName: "1-е", side: "zsu", position: { lat: 50.6, lon: 30.2 }, suppression: 0.75, selected: true },
      { id: "u_sup", shortName: "2-е", side: "zsu", position: { lat: 50.601, lon: 30.202 }, suppression: 40 },
    ];

    renderSymbols(ctx, units, vp, { selectedUnitId: "u_sel" });
    const fillRects = ops.filter((o) => Array.isArray(o) && o[0] === "fillRect");
    assert(fillRects.length >= 4, "для обоих подавленных юнитов должны рисоваться полосы подавления");
    const dashes = ops.filter((o) => Array.isArray(o) && o[0] === "setLineDash");
    assert(dashes.length >= 2, "выбранный юнит должен рисовать пунктирное кольцо выделения");
  });

  test("hitTestSymbols: мобильный радиус >= 24px, клик по раскрытому бойцу возвращает родительское отделение (ОШС)", () => {
    const vp14 = makeViewport(14, 2);
    const uNear = { id: "u_near", side: "zsu", position: { lat: 50.6, lon: 30.2 }, soldiers: sampleSoldiers(), tacticalAction: "defend", sectorBearingDeg: 90 };
    const uMid = { id: "u_mid", side: "rf", position: { lat: 50.6, lon: 30.2003 } };
    const uFar = { id: "u_far", side: "zsu", position: { lat: 50.6, lon: 30.205 } };

    const hits = hitTestSymbols(400, 300, [uFar, uMid, uNear], vp14, 10);
    assertEqual(hits.length, 2, "при радиусе < 24px должен применяться минимум 24px");
    assertEqual(hits[0].unit.id, "u_near", "nearest unit");
    assertEqual(hits[1].unit.id, "u_mid", "second unit");
    assert(hits[0].distPx <= hits[1].distPx, "sorted by distPx");

    const hitsObj = hitTestSymbols(400, 300, [uFar, uMid, uNear], vp14, { radiusPx: 28 });
    assertEqual(hitsObj.length, 2, "options object radiusPx");

    const miss = hitTestSymbols(50, 50, [uNear, uMid, uFar], vp14, 28);
    assertEqual(miss.length, 0, "miss returns []");

    const vp17 = makeViewport(17, 2);
    const layout = computeSoldierFormationLayout(uNear.soldiers, 400, 300, { posture: "defense", bearingDeg: 90, minSpacingPx: 24 });
    const sniperSlot = layout.find((sl) => sl.soldier.id === "s5");
    assert(Boolean(sniperSlot), "позиция снайпера должна быть вычислена");
    const soldierHits = hitTestSymbols(sniperSlot.x, sniperSlot.y, [uNear], vp17, 24);
    assertEqual(soldierHits.length, 1, "должно вернуться ровно одно родительское отделение");
    assertEqual(soldierHits[0].unit.id, "u_near", "parent unit id");
    assertEqual(soldierHits[0].soldierId, "s5", "clicked soldierId metadata");
  });

  test("детерминизм и гигиена: нет недетерминированного RNG и нет запрещённой аббревиатуры", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "ui", "mgrs_symbols_layer.js"), "utf8");
    const tst = fs.readFileSync(path.join(REPO_ROOT, "tests", "mgrs_symbols_layer.test.mjs"), "utf8");
    const rngToken = "Math." + "random(";
    const forbidden = "\u0411\u0420\u041e";
    assert(!src.includes(rngToken), "в ui/mgrs_symbols_layer.js не должно быть недетерминированного RNG");
    assert(!src.includes(forbidden), "в ui/mgrs_symbols_layer.js не должно быть запрещённой аббревиатуры");
    assert(!tst.includes(forbidden), "в tests/mgrs_symbols_layer.test.mjs не должно быть запрещённой аббревиатуры");
  });

  return summarize();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const res = run();
  for (const r of res.results) {
    console.log((r.ok ? "  PASS  " : "  FAIL  ") + r.name + (r.ok ? "" : "\n        " + r.error));
  }
  console.log("[mgrs_symbols_layer] " + res.passed + "/" + res.total + " PASS" + (res.failed ? " (" + res.failed + " FAIL)" : ""));
  process.exit(res.failed ? 1 : 0);
}
