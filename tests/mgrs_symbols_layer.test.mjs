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
  computeSquadFormationSpan,
  computeSquadActionArrowGeometry,
  computeReconLightningRaysGeometry,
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


  test("широкая стрелка приказа раскрытого отделения на zoom >= 16: во всю ширину построения и >= 4x прежнего значка", () => {
    assertEqual(typeof computeSquadActionArrowGeometry, "function", "computeSquadActionArrowGeometry export");
    assertEqual(typeof computeSquadFormationSpan, "function", "computeSquadFormationSpan export");
    const soldiers = sampleSoldiers();
    const prevArrowWidthPx = 28;

    for (const [action, bearing] of [["attack_by_fire", 90], ["attack", 45], ["support_by_fire", 0], ["move_route", 135], ["withdraw", 270], ["ambush", 200]]) {
      const unit = {
        id: "sq_" + action,
        shortName: "1-е отд.",
        side: "zsu",
        position: { lat: 50.6, lon: 30.2 },
        tacticalAction: action,
        sectorBearingDeg: bearing,
        soldiers,
      };
      const layout = computeSoldierFormationLayout(soldiers, 400, 300, {
        actionKey: action,
        bearingDeg: bearing,
        minSpacingPx: 24,
      });
      const geom = computeSquadActionArrowGeometry({ anchorX: 400, anchorY: 300, bearingDeg: bearing, layout, soldierSizePx: 22 });
      const baseWidth = Math.hypot(geom.baseRight.x - geom.baseLeft.x, geom.baseRight.y - geom.baseLeft.y);

      assert(geom.arrowSpanWidthPx >= geom.formationWidthPx - 1e-6, action + ": стрелка покрывает ширину построения");
      assert(geom.arrowSpanWidthPx >= prevArrowWidthPx * 4 - 1e-6, action + ": стрелка минимум в 4 раза шире прежнего значка");
      assert(Math.abs(baseWidth - geom.arrowSpanWidthPx) < 1e-6, action + ": основание стрелки равно её ширине");
      assert(geom.widthRatio >= 4, action + ": widthRatio >= 4, получено " + geom.widthRatio.toFixed(2));

      // Поперечный габарит бойцов (без значков) должен помещаться в ширину стрелки.
      const rad = ((bearing - 90) * Math.PI) / 180;
      const rx = -Math.sin(rad);
      const ry = Math.cos(rad);
      const lats = layout.map((sl) => (sl.x - 400) * rx + (sl.y - 300) * ry);
      const soldierSpan = Math.max(...lats) - Math.min(...lats);
      assert(geom.arrowSpanWidthPx >= soldierSpan, action + ": ширина стрелки >= разброс бойцов по фронту");

      // Наконечник направлен по bearingDeg от центра основания.
      const tipDx = geom.tip.x - geom.baseCenter.x;
      const tipDy = geom.tip.y - geom.baseCenter.y;
      const tipBearing = ((Math.atan2(tipDy, tipDx) * 180) / Math.PI + 90 + 360) % 360;
      const diff = Math.abs(((tipBearing - bearing + 540) % 360) - 180);
      assert(diff < 0.5, action + ": наконечник смотрит по bearingDeg (diff=" + diff.toFixed(2) + ")");
      assertEqual(geom.polygon.length, 5, action + ": полигон стрелки из 5 вершин");

      // Рендер через renderSymbols на mock Canvas 2D: полигон широкой стрелки реально рисуется.
      clearSymbolCache();
      const { ctx, ops } = createMockCtx();
      renderSymbols(ctx, [unit], makeViewport(17, 2), { showIndividualSoldiers: true });
      const idx = ops.findIndex((o, i) => Array.isArray(o) && o[0] === "moveTo"
        && Math.abs(o[1] - geom.polygon[0].x) < 1e-6 && Math.abs(o[2] - geom.polygon[0].y) < 1e-6
        && Array.isArray(ops[i + 1]) && ops[i + 1][0] === "lineTo"
        && Math.abs(ops[i + 1][1] - geom.polygon[1].x) < 1e-6 && Math.abs(ops[i + 1][2] - geom.polygon[1].y) < 1e-6);
      assert(idx >= 0, action + ": renderSymbols рисует широкую стрелку отделения");
      const tipDrawn = ops.some((o) => Array.isArray(o) && o[0] === "lineTo"
        && Math.abs(o[1] - geom.tip.x) < 1e-6 && Math.abs(o[2] - geom.tip.y) < 1e-6);
      assert(tipDrawn, action + ": наконечник широкой стрелки отрисован");
    }

    // На дальнем зуме (zoom < 16) отделение не раскрыто — прежний компактный значок действия, без широкой стрелки.
    clearSymbolCache();
    const far = createMockCtx();
    const farUnit = { id: "sq_far", shortName: "1-е отд.", side: "zsu", position: { lat: 50.6, lon: 30.2 }, tacticalAction: "attack_by_fire", sectorBearingDeg: 90, soldiers };
    renderSymbols(far.ctx, [farUnit], makeViewport(14, 2));
    const farLayout = computeSoldierFormationLayout(soldiers, 400, 300, { actionKey: "attack_by_fire", bearingDeg: 90, minSpacingPx: 24 });
    const farGeom = computeSquadActionArrowGeometry({ anchorX: 400, anchorY: 300, bearingDeg: 90, layout: farLayout, soldierSizePx: 22 });
    const farWide = far.ops.some((o) => Array.isArray(o) && o[0] === "lineTo"
      && Math.abs(o[1] - farGeom.tip.x) < 1e-6 && Math.abs(o[2] - farGeom.tip.y) < 1e-6);
    assert(!farWide, "на zoom=14 широкая стрелка отделения не рисуется");

    // Малое построение всё равно получает стрелку не уже 4x прежнего значка.
    const tiny = computeSquadActionArrowGeometry({ anchorX: 0, anchorY: 0, bearingDeg: 90, layout: [{ x: 0, y: -10 }, { x: 0, y: 10 }], soldierSizePx: 22 });
    assert(tiny.arrowSpanWidthPx >= prevArrowWidthPx * 4, "узкое построение: минимум 4x");
  });

  test("разведка раскрытого отделения: две стрелки-молнии из центра влево и вправо, без оторванных значков по краям", () => {
    assertEqual(typeof computeReconLightningRaysGeometry, "function", "computeReconLightningRaysGeometry export");
    const cx = 400;
    const cy = 300;
    for (const [bearing, width] of [[90, 60], [45, 80], [270, 50], [0, 70]]) {
      const g = computeReconLightningRaysGeometry({ cx, cy, bearingDeg: bearing, widthDeg: width, rangePx: 80 });
      assertEqual(g.origin.x, cx, "origin.x");
      assertEqual(g.origin.y, cy, "origin.y");
      for (const [name, ray, side] of [["left", g.leftRay, bearing - width / 2], ["right", g.rightRay, bearing + width / 2]]) {
        assert(Math.hypot(ray.points[0].x - cx, ray.points[0].y - cy) < 1e-9, name + ": луч начинается в центре отделения");
        assert(ray.points.length >= 5, name + ": есть промежуточные вершины зигзага-молнии");
        const sideRad = ((side - 90) * Math.PI) / 180;
        const ux = Math.cos(sideRad);
        const uy = Math.sin(sideRad);
        const tipAlong = (ray.tip.x - cx) * ux + (ray.tip.y - cy) * uy;
        const tipOff = Math.abs(-(ray.tip.x - cx) * uy + (ray.tip.y - cy) * ux);
        assert(tipAlong > 40 && tipOff < 1e-6, name + ": наконечник лежит на границе сектора");
        // Зигзаг: хотя бы одна промежуточная вершина заметно смещена вбок от оси луча.
        const offsets = ray.points.slice(1, -1).map((p) => Math.abs(-(p.x - cx) * uy + (p.y - cy) * ux));
        assert(Math.max(...offsets) >= 5, name + ": молния имеет боковой излом");
        assertEqual(ray.arrowHead.length, 3, name + ": наконечник стрелки");
        assert(Math.hypot(ray.arrowHead[1].x - ray.tip.x, ray.arrowHead[1].y - ray.tip.y) < 1e-9, name + ": наконечник в конце луча");
        assert(Math.hypot(ray.arrowHead[0].x - ray.tip.x, ray.arrowHead[0].y - ray.tip.y) > 5, name + ": крыло наконечника");
      }
      // Лучи расходятся симметрично по разные стороны от оси сектора.
      const cRad = ((bearing - 90) * Math.PI) / 180;
      const crx = -Math.sin(cRad);
      const cry = Math.cos(cRad);
      const leftSide = (g.leftRay.tip.x - cx) * crx + (g.leftRay.tip.y - cy) * cry;
      const rightSide = (g.rightRay.tip.x - cx) * crx + (g.rightRay.tip.y - cy) * cry;
      assert(leftSide < -5 && rightSide > 5, "лучи расходятся влево и вправо (bearing " + bearing + ")");
      assert(Math.abs(leftSide + rightSide) < 1e-6, "симметрия лучей");
    }

    const soldiers = sampleSoldiers();
    const cases = [
      { id: "rec_sector", shortName: "Разв.", side: "zsu", position: { lat: 50.6, lon: 30.2 }, observationSector: { bearingDeg: 45, widthDeg: 60, rangePx: 80 }, soldiers },
      { id: "rec_action", shortName: "Разв.", side: "rf", position: { lat: 50.6, lon: 30.2 }, tacticalAction: "recon", sectorBearingDeg: 120, sectorWidthDeg: 70, sectorRangePx: 76, soldiers },
      { id: "rec_both", shortName: "Разв.", side: "zsu", position: { lat: 50.6, lon: 30.2 }, tacticalAction: "recon", reconSector: { bearingDeg: 300, widthDeg: 50, rangePx: 70 }, soldiers },
    ];
    for (const unit of cases) {
      clearSymbolCache();
      const { ctx, ops } = createMockCtx();
      renderSymbols(ctx, [unit], makeViewport(17, 2), { showIndividualSoldiers: true });
      const sector = unit.observationSector || unit.reconSector || { bearingDeg: unit.sectorBearingDeg, widthDeg: unit.sectorWidthDeg, rangePx: unit.sectorRangePx };
      const g = computeReconLightningRaysGeometry({ cx, cy, bearingDeg: sector.bearingDeg, widthDeg: sector.widthDeg, rangePx: sector.rangePx });
      for (const ray of [g.leftRay, g.rightRay]) {
        const found = ops.some((o, i) => Array.isArray(o) && o[0] === "moveTo" && Math.abs(o[1] - cx) < 1e-6 && Math.abs(o[2] - cy) < 1e-6
          && ray.points.slice(1).every((p, k) => Array.isArray(ops[i + 1 + k]) && ops[i + 1 + k][0] === "lineTo"
            && Math.abs(ops[i + 1 + k][1] - p.x) < 1e-6 && Math.abs(ops[i + 1 + k][2] - p.y) < 1e-6));
        assert(found, unit.id + ": молния из центра отделения отрисована");
        const head = ops.some((o, i) => Array.isArray(o) && o[0] === "moveTo"
          && Math.abs(o[1] - ray.arrowHead[0].x) < 1e-6 && Math.abs(o[2] - ray.arrowHead[0].y) < 1e-6
          && Array.isArray(ops[i + 1]) && ops[i + 1][0] === "lineTo"
          && Math.abs(ops[i + 1][1] - ray.tip.x) < 1e-6 && Math.abs(ops[i + 1][2] - ray.tip.y) < 1e-6);
        assert(head, unit.id + ": наконечник молнии отрисован");
      }
      // Оторванные значки recon по краям сектора (и мелкий значок recon) попали бы в SVG-кэш как знаки действий.
      const withRecon = getSymbolCacheStats().size;
      clearSymbolCache();
      const plain = createMockCtx();
      renderSymbols(plain.ctx, [{ ...unit, observationSector: undefined, reconSector: undefined, tacticalAction: undefined }], makeViewport(17, 2), { showIndividualSoldiers: true });
      assertEqual(withRecon, getSymbolCacheStats().size, unit.id + ": нет оторванных значков recon по краям сектора");
    }

    // На zoom=14 (отделение не раскрыто) сохраняются прежние значки разведки по краям сектора.
    clearSymbolCache();
    const far = createMockCtx();
    renderSymbols(far.ctx, [cases[0]], makeViewport(14, 2));
    const gFar = computeReconLightningRaysGeometry({ cx, cy, bearingDeg: 45, widthDeg: 60, rangePx: 80 });
    const farBolt = far.ops.some((o, i) => Array.isArray(o) && o[0] === "moveTo" && Math.abs(o[1] - cx) < 1e-6 && Math.abs(o[2] - cy) < 1e-6
      && gFar.leftRay.points.slice(1).every((p, k) => Array.isArray(far.ops[i + 1 + k]) && far.ops[i + 1 + k][0] === "lineTo"
        && Math.abs(far.ops[i + 1 + k][1] - p.x) < 1e-6 && Math.abs(far.ops[i + 1 + k][2] - p.y) < 1e-6));
    assert(!farBolt, "на zoom=14 молнии раскрытого отделения не рисуются");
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
