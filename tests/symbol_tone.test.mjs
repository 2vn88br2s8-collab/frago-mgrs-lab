// Тесты второго оттенка синего (symbolTone: "dark_blue") для режима «Полигон».
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as R from "../src/nato_symbol_renderer.js";

const DARK = "dark_blue";
const UNIT_FILL_NORMAL = "#80E0FF";
const CIRCLE_INK_NORMAL = "#0055CC";

function frameTag(svg, cls) {
  const re = new RegExp('<(\\w+)[^>]*class="frame ' + cls + '[ "][^>]*>');
  const m = re.exec(svg);
  return m ? m[0] : null;
}

function attr(tag, name) {
  const m = new RegExp(" " + name + '="([^"]*)"').exec(tag ?? "");
  return m ? m[1] : null;
}

function lum(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
}

function isBlue(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return b > r && b >= g;
}

// Выборка SVG без symbolTone, снятая с немодифицированного рендерера на 15ba460.
function baselineSamples() {
  const sides = [undefined, "zsu", "rf", "friendly", "hostile", "neutral", "unknown", "suspect", "assumed_friendly", "pending"];
  const out = {};
  const add = (k, f) => { try { out[k] = f(); } catch (e) { out[k] = "ERR " + e.message; } };
  for (const side of sides) {
    const o = side === undefined ? {} : { side };
    for (const uc of ["infantry", "mechanized", "armor", "artillery", "self_propelled_artillery", "mortar", "reconnaissance", "atgm", "air_defense", "logistics"]) {
      for (const ech of [undefined, "squad", "platoon", "company"]) {
        for (const hq of [false, true]) {
          add(["unit", side, uc, ech, hq].join("|"), () => R.renderUnitSvg({ unitClass: uc, echelon: ech, hq, side }, { ...o, echelon: ech, hq }));
        }
      }
    }
    for (const v of ["ifv", "apc", "mbt", "howitzer", "gun", "sp_howitzer", "mortar", "trench", "bmp2", "btr80", "t72b", "d30"]) {
      for (const hd of [0, 45]) add(["veh", side, v, hd].join("|"), () => R.renderVehicleSvg(v, { ...o, headingDeg: hd }));
      add(["vehobj", side, v].join("|"), () => R.renderVehicleSvg({ profileId: v, side }));
    }
    for (const w of ["ak74", "pkm", "rpg7", "svd", "fagot", "igla", "mortar82", "rpk74", "nsv", "pm_pistol"]) {
      add(["sol", side, w].join("|"), () => R.renderSoldierSvg(w, o));
      add(["solobj", side, w].join("|"), () => R.renderSoldierSvg({ mapSymbol: { weaponId: w }, side, statuses: { woundLevel: "light" } }));
      add(["solmedic", side, w].join("|"), () => R.renderSoldierSvg({ mapSymbol: { weaponId: w }, side, isMedic: true }));
    }
    for (const a of ["attack", "recon", "ambush", "defend", "move_route"]) {
      add(["act", side, a].join("|"), () => R.renderActionSvg(a, o));
    }
    for (const t of ["bmp2", "pkm", { kind: "unit", unitClass: "infantry", side }, { unitClass: "armor", side }, { equipmentClass: "mbt", side }]) {
      add(["tac", side, JSON.stringify(t)].join("|"), () => R.renderTacticalSymbolSvg(t, o));
    }
    add(["unitstr", side].join("|"), () => R.renderUnitSvg("infantry", o));
    add(["nostatus", side].join("|"), () => R.renderVehicleSvg("mbt", { ...o, status: "destroyed" }));
    add(["noframe", side].join("|"), () => R.renderSoldierSvg("ak74", { ...o, showFrame: false }));
    add(["label", side].join("|"), () => R.renderUnitSvg("infantry", { ...o, label: 'A&B <x>', size: 48 }));
  }
  return out;
}

export function run() {
  suite("symbol_tone");

  test("Экспорт: resolveSymbolTone, константы оттенка и цвета", () => {
    assertEqual(typeof R.resolveSymbolTone, "function");
    assertEqual(R.SYMBOL_TONE_DARK_BLUE, DARK);
    assert(R.SYMBOL_TONES.includes(DARK));
    assertEqual(R.DARK_BLUE_TONE_COLORS.unitFill, "#4FB3E8");
    assertEqual(R.DARK_BLUE_TONE_COLORS.circleInk, "#003A8C");
    assert(Object.isFrozen(R.DARK_BLUE_TONE_COLORS));
  });

  test("resolveSymbolTone: опция, объект, приоритет опции, неизвестные значения", () => {
    assertEqual(R.resolveSymbolTone({}, { symbolTone: DARK }), DARK);
    assertEqual(R.resolveSymbolTone({ symbolTone: DARK }), DARK);
    assertEqual(R.resolveSymbolTone({ symbolTone: DARK }, {}), DARK);
    assertEqual(R.resolveSymbolTone({ symbolTone: DARK }, { symbolTone: undefined }), DARK);
    assertEqual(R.resolveSymbolTone({ symbolTone: DARK }, { symbolTone: "normal" }), null);
    assertEqual(R.resolveSymbolTone({ symbolTone: DARK }, { symbolTone: null }), null);
    assertEqual(R.resolveSymbolTone({}, { symbolTone: DARK }), DARK);
    assertEqual(R.resolveSymbolTone({ symbolTone: "sepia" }, {}), null);
    assertEqual(R.resolveSymbolTone("infantry", { symbolTone: DARK }), DARK);
    assertEqual(R.resolveSymbolTone(null, null), null);
    assertEqual(R.resolveSymbolTone(undefined), null);
  });

  test("Подразделение: опция dark_blue даёт дружественный прямоугольник с более тёмной синей заливкой", () => {
    const svg = R.renderUnitSvg({ unitClass: "infantry", echelon: "squad", side: "zsu" }, { side: "zsu", echelon: "squad", symbolTone: DARK });
    const frame = frameTag(svg, "frame-friendly");
    assert(frame && frame.startsWith("<rect"), "friendly rectangle: " + frame);
    const fill = attr(frame, "fill");
    assertEqual(fill, R.DARK_BLUE_TONE_COLORS.unitFill);
    assert(lum(fill) < lum(UNIT_FILL_NORMAL), "fill darker than " + UNIT_FILL_NORMAL);
    assert(lum(fill) > 110, "fill still light/medium blue");
    assert(isBlue(fill), "fill is blue");
    assert(svg.includes('data-symbol-tone="dark_blue"'));
    assert(svg.includes('stroke="#000000"'), "inner glyph stays black and legible");
    assert(!svg.includes('fill="' + UNIT_FILL_NORMAL + '"'), "no normal fill");
  });

  test("Подразделение противника с dark_blue всё равно в дружественном прямоугольнике", () => {
    for (const side of ["rf", "hostile", "neutral", "unknown"]) {
      const normal = R.renderUnitSvg({ unitClass: "mechanized", echelon: "platoon", side }, { side, echelon: "platoon" });
      const toned = R.renderUnitSvg({ unitClass: "mechanized", echelon: "platoon", side }, { side, echelon: "platoon", symbolTone: DARK });
      assert(!normal.includes('class="frame frame-friendly"'), side + " normal is not friendly frame");
      const frame = frameTag(toned, "frame-friendly");
      assert(frame && frame.startsWith("<rect"), side + " toned friendly rectangle");
      assertEqual(attr(frame, "fill"), "#4FB3E8", side);
      assert(!toned.includes("frame-hostile") && !toned.includes("frame-neutral") && !toned.includes("frame-unknown"), side + " no other frame");
      // Значок механизированной пехоты в дружественной рамке тянется от углов прямоугольника.
      assert(toned.includes('<line x1="7" y1="19.01" x2="57" y2="52.34"'), side + " friendly-frame glyph geometry");
    }
  });

  test("Техника: dark_blue — прозрачный круг с более тёмным синим контуром, значком и подвижностью", () => {
    for (const side of ["zsu", "rf"]) {
      const svg = R.renderVehicleSvg("bmp2", { side, symbolTone: DARK });
      const frame = frameTag(svg, "frame-friendly");
      assert(frame && frame.startsWith("<circle") && frame.includes("frame-circle"), side + " friendly circle");
      assertEqual(attr(frame, "fill"), "none", side + " circle unfilled");
      assertEqual(attr(frame, "stroke"), "#003A8C", side + " darker outline");
      assert(lum("#003A8C") < lum(CIRCLE_INK_NORMAL) - 20, "outline noticeably darker than " + CIRCLE_INK_NORMAL);
      assert(isBlue("#003A8C"));
      assert(!svg.includes(CIRCLE_INK_NORMAL), side + " no normal ink");
      assert(!svg.includes("#CC1111"), side + " no hostile red");
      const glyph = /<g class="glyph"[\s\S]*?<\/g>/.exec(svg)[0];
      assert(glyph.includes('stroke="#003A8C"'), side + " glyph darker blue");
      const mob = /<g class="mobility[\s\S]*?<\/g>/.exec(svg)[0];
      assert(mob.includes('stroke="#003A8C"'), side + " mobility darker blue");
      const circles = svg.match(/<circle[^>]*class="frame [^"]*"[^>]*>/g) ?? [];
      assert(circles.length === 1 && circles.every((c) => attr(c, "fill") === "none"), side + " no filled frame circle");
    }
  });

  test("Боец: dark_blue — прозрачный круг с более тёмным синим контуром и значком оружия", () => {
    for (const w of ["ak74", "pkm", "rpg7", "svd"]) {
      for (const side of ["zsu", "rf"]) {
        const svg = R.renderSoldierSvg(w, { side, symbolTone: DARK });
        const frame = frameTag(svg, "frame-friendly");
        assert(frame && frame.startsWith("<circle") && frame.includes("frame-circle"), w + " " + side + " friendly circle");
        assertEqual(attr(frame, "fill"), "none", w + " unfilled");
        assertEqual(attr(frame, "stroke"), "#003A8C", w + " darker outline");
        const glyph = /<g class="glyph"[\s\S]*?<\/g>/.exec(svg)[0];
        assert(glyph.includes('stroke="#003A8C"'), w + " glyph darker blue");
        assert(!svg.includes("#CC1111"), w + " no hostile red");
      }
    }
    const wounded = R.renderSoldierSvg({ mapSymbol: { weaponId: "ak74" }, side: "zsu", isMedic: true, statuses: { woundLevel: "light" } }, { symbolTone: DARK });
    assert(wounded.includes('data-marker="medic"') && wounded.includes('data-marker="wounded"'), "markers preserved");
    assertEqual(attr(frameTag(wounded, "frame-friendly"), "stroke"), "#003A8C");
  });

  test("Оттенок берётся с объекта, если опция не передана; явная опция важнее объекта", () => {
    const unit = { unitClass: "armor", side: "rf", symbolTone: DARK };
    const veh = { profileId: "t72b", side: "rf", symbolTone: DARK };
    const sol = { mapSymbol: { weaponId: "pkm" }, side: "rf", symbolTone: DARK };
    assertEqual(R.renderUnitSvg(unit, { side: "rf" }), R.renderUnitSvg({ ...unit, symbolTone: undefined }, { side: "rf", symbolTone: DARK }));
    assertEqual(attr(frameTag(R.renderUnitSvg(unit), "frame-friendly"), "fill"), "#4FB3E8");
    assertEqual(attr(frameTag(R.renderVehicleSvg(veh), "frame-friendly"), "stroke"), "#003A8C");
    assertEqual(attr(frameTag(R.renderSoldierSvg(sol), "frame-friendly"), "stroke"), "#003A8C");

    const plainUnit = { unitClass: "armor", side: "rf" };
    assertEqual(R.renderUnitSvg(unit, { side: "rf", symbolTone: "normal" }), R.renderUnitSvg(plainUnit, { side: "rf" }));
    assertEqual(R.renderVehicleSvg(veh, { symbolTone: null }), R.renderVehicleSvg({ profileId: "t72b", side: "rf" }));
    assertEqual(R.renderSoldierSvg(sol, { symbolTone: "other" }), R.renderSoldierSvg({ mapSymbol: { weaponId: "pkm" }, side: "rf" }));
    assertEqual(R.renderUnitSvg(plainUnit, { side: "rf", symbolTone: DARK }), R.renderUnitSvg(unit, { side: "rf" }));
  });

  test("Универсальный вход renderTacticalSymbolSvg учитывает оттенок для всех трёх видов знаков", () => {
    const u = R.renderTacticalSymbolSvg({ kind: "unit", unitClass: "infantry", side: "rf" }, { symbolTone: DARK });
    assertEqual(attr(frameTag(u, "frame-friendly"), "fill"), "#4FB3E8");
    const v = R.renderTacticalSymbolSvg({ equipmentClass: "mbt", side: "rf", symbolTone: DARK }, { kind: "vehicle" });
    assertEqual(attr(frameTag(v, "frame-friendly"), "stroke"), "#003A8C");
    const s = R.renderTacticalSymbolSvg("pkm", { side: "rf", symbolTone: DARK });
    assertEqual(attr(frameTag(s, "frame-friendly"), "stroke"), "#003A8C");
    const u2 = R.renderTacticalSymbolSvg({ unitClass: "armor", side: "rf", symbolTone: DARK });
    assertEqual(attr(frameTag(u2, "frame-friendly"), "fill"), "#4FB3E8");
  });

  test("Неизвестный оттенок — обычная отрисовка без исключений", () => {
    for (const tone of ["purple", "", "DARK_BLUE", 1, {}, false]) {
      assertEqual(R.renderUnitSvg("infantry", { side: "zsu", symbolTone: tone }), R.renderUnitSvg("infantry", { side: "zsu" }));
      assertEqual(R.renderVehicleSvg("mbt", { side: "rf", symbolTone: tone }), R.renderVehicleSvg("mbt", { side: "rf" }));
      assertEqual(R.renderSoldierSvg("ak74", { side: "rf", symbolTone: tone }), R.renderSoldierSvg("ak74", { side: "rf" }));
    }
    assertEqual(R.renderUnitSvg({ unitClass: "infantry", symbolTone: "weird" }), R.renderUnitSvg({ unitClass: "infantry" }));
  });

  test("Обычные знаки без symbolTone побайтно совпадают с рендерером на 15ba460", () => {
    const out = baselineSamples();
    const keys = Object.keys(out).sort();
    assertEqual(keys.length, 1600, "sample count");
    assertEqual(keys.filter((k) => out[k].startsWith("ERR")).length, 0, "no errors in samples");
    const hash = createHash("sha256").update(keys.map((k) => k + "\u0000" + out[k]).join("\u0001")).digest("hex");
    assertEqual(hash, "e55f605e6d45b26c7611608aed34d845844f943f95f12a88b6c0faa9e6a2f024", "baseline hash");
    assert(!Object.values(out).some((v) => v.includes("data-symbol-tone")), "no tone attribute in normal output");
    // Явно «обычный» оттенок тоже не меняет вывод.
    assertEqual(R.renderUnitSvg("infantry", { side: "zsu", symbolTone: undefined }), R.renderUnitSvg("infantry", { side: "zsu" }));
  });

  test("Кэш: в рендерере нет кэша знаков (кэш живёт в ui/mgrs_symbols_layer.js)", () => {
    const src = readFileSync(new URL("../src/nato_symbol_renderer.js", import.meta.url), "utf8");
    assert(!/new Map\(|cache/i.test(src), "renderer has no symbol cache");
    // Разные оттенки дают разный SVG, поэтому ключ внешнего кэша обязан включать оттенок.
    assert(R.renderUnitSvg("infantry", { side: "zsu", symbolTone: DARK }) !== R.renderUnitSvg("infantry", { side: "zsu" }));
    assert(R.renderVehicleSvg("bmp2", { side: "zsu", symbolTone: DARK }) !== R.renderVehicleSvg("bmp2", { side: "zsu" }));
    assert(R.renderSoldierSvg("ak74", { side: "zsu", symbolTone: DARK }) !== R.renderSoldierSvg("ak74", { side: "zsu" }));
  });

  test("Детерминизм и гигиена: 0 Math.random, 0 запрещённой аббревиатуры", () => {
    assertEqual(R.renderUnitSvg("infantry", { symbolTone: DARK }), R.renderUnitSvg("infantry", { symbolTone: DARK }));
    assertEqual(R.renderVehicleSvg("bmp2", { symbolTone: DARK }), R.renderVehicleSvg("bmp2", { symbolTone: DARK }));
    assertEqual(R.renderSoldierSvg("rpg7", { symbolTone: DARK }), R.renderSoldierSvg("rpg7", { symbolTone: DARK }));
    const banned = /\u0411\u0420\u041e/;
    for (const f of ["../src/nato_symbol_renderer.js", "./symbol_tone.test.mjs"]) {
      const text = readFileSync(new URL(f, import.meta.url), "utf8");
      assert(!text.includes("Math." + "random("), f + " randomness");
      assert(!banned.test(text), f + " banned abbreviation");
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
  const { results, passed, failed, total } = summarize();
  for (const r of results) {
    console.log((r.ok ? "PASS" : "FAIL") + "  " + r.name);
    if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "      " + l).join("\n"));
  }
  console.log("symbol_tone: " + passed + "/" + total + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
}
