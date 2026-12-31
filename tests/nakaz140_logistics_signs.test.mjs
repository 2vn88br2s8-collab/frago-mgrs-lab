// Знаки медицинского и логистического обеспечения по Наказу №140.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as R from "../src/nato_symbol_renderer.js";
import { buildUnitSymbolDescriptor } from "../ui/mgrs_symbols_layer.js";
import { createDefaultSandboxSetup, buildSandboxScenario } from "../src/quick_battle.js";
import { getLogisticsNetwork, SANDBOX_LOGISTICS_DATA } from "../src/sandbox_logistics_network.js";

const CODES = {
  "6.10-002": "battalion_medical_point",
  "6.10-010": "casualty_collection_point",
  "6.10-013": "sanitary_apc",
  "6.8.3-002": "combat_supply_point",
  "6.8.5-019": "fuel_refuel_point",
  "6.8.5-003": "automobile_platoon",
  "6.8.1-008": "repair_recovery_unit",
  "6.2.8-009": "automobile",
};

function count(svg, re) { return (svg.match(re) || []).length; }

suite("nakaz140 support signs");

test("every order code resolves and renders for both sides", () => {
  for (const [code, key] of Object.entries(CODES)) {
    assertEqual(R.resolveNakaz140SupportSign(code).key, key, code);
    for (const side of ["zsu", "rf"]) {
      const svg = R.renderTacticalSymbolSvg(code, { side, size: 64 });
      assert(svg.includes('data-order-code="' + code + '"'), code + " order code attr");
      assert(svg.includes('data-symbol-id="n140_' + key + '"'), code + " symbol id");
      assert(svg.startsWith("<svg"), code + " svg");
    }
  }
});

test("sandbox node kinds and carriers resolve to their codes", () => {
  const cases = [
    [{ kind: "battalion_medical", side: "zsu" }, "6.10-002"],
    [{ kind: "platoon_collection", side: "zsu" }, "6.10-010"],
    [{ kind: "battalion_ammo_point", side: "rf" }, "6.8.3-002"],
    [{ kind: "company_supply_point", side: "rf" }, "6.8.3-002"],
    [{ kind: "refuel_point", side: "zsu" }, "6.8.5-019"],
    [{ kind: "battalion_truck", unitId: "u1", side: "zsu" }, "6.2.8-009"],
    [{ kind: "battalion_medical", unitId: "m1", side: "zsu" }, "6.10-013"],
    [{ symbol: { status: "missing_in_renderer", orderEntryId: "6.8.5-003" } }, "6.8.5-003"],
    [{ symbolCompliance: { orderEntryId: "6.8.1-008" } }, "6.8.1-008"],
    [{ structureRole: "transport" }, "6.8.5-003"],
    [{ structureRole: "repair_base" }, "6.8.1-008"],
  ];
  for (const [obj, code] of cases) {
    const sign = R.resolveNakaz140SupportSign(obj);
    assert(sign, "resolved " + JSON.stringify(obj));
    assertEqual(sign.orderCode, code, JSON.stringify(obj));
    assert(R.renderTacticalSymbolSvg(obj, { size: 48 }).includes('data-order-code="' + code + '"'), "render " + code);
  }
});

test("items without a sign in the order are not substituted", () => {
  for (const role of ["zvrez_company", "armour_company"]) {
    assertEqual(R.resolveNakaz140SupportSign({ kind: role }), null, role);
  }
  let threw = false;
  try { R.renderNakaz140SupportSvg({ kind: "completely_unknown_item" }); } catch { threw = true; }
  assert(threw, "unknown sign still throws instead of substituting");
});

function assertNoCompliance(svg, context) {
  assert(!/compliance|by_type|missing_in_order|не точна відповідність|<metadata/i.test(svg), context + " no compliance data in SVG");
}

const MISSING = {
  zvrez: "ЗВРез",
  zvrez_company: "ЗВРез",
  zvrez_battalion: "ЗВРез",
  armour_group: "Бронегруппа",
  armour_company: "Бронегруппа",
  armour_battalion: "Бронегруппа",
};

function assertPlaceholder(svg, label, side, context) {
  assertNoCompliance(svg, context);
  assert(svg.includes('class="frame frame-'), context + " placeholder");
  assert(svg.includes("<title>" + label + "</title>"), context + " label");
  const group = /<g class="placeholder-label">(.*)<\/g>/.exec(svg);
  assert(group, context + " text label group");
  const texts = [...group[1].matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]).join(" ");
  assertEqual(texts, label, context + " visible text");
  const placeholders = svg.replace(/<text[^>]*>[^<]*<\/text>/g, "");
  assert(!placeholders.includes('class="glyph'), context + " no sign glyph");
  assert(!svg.includes("data-order-code"), context + " no order code");
  assertEqual(count(svg, /<(line|polyline|circle) /g), 0, context + " no glyph primitives");
  assertEqual(count(svg, /class="frame /g), 1, context + " one plain frame");
  const ink = side === "rf" ? "#CC1111" : "#0055CC";
  assert(svg.includes('stroke="' + ink + '"'), context + " side colour frame");
}

test("items missing from the order render a text placeholder in every entry point", () => {
  for (const [key, label] of Object.entries(MISSING)) {
    assertEqual(R.resolveNakaz140SupportSign(key), null, key + " is not an order sign");
    for (const side of ["zsu", "rf"]) {
      for (const fn of ["renderUnitSvg", "renderTacticalSymbolSvg", "renderNakaz140SupportSvg", "renderVehicleSvg"]) {
        const context = fn + " " + key + " " + side;
        assertPlaceholder(R[fn](key, { side }), label, side, context + " string");
        const obj = { kind: key, side, unitClass: "infantry", structureRole: "medical" };
        assertPlaceholder(R[fn](obj), label, side, context + " object");
        assertEqual(obj.symbolCompliance, "missing_in_order", context + " object compliance");
      }
    }
  }
  const existing = { unitClass: "zvrez", side: "rf", symbolCompliance: { status: "missing_in_renderer", orderSection: null } };
  R.renderUnitSvg(existing);
  assertEqual(existing.symbolCompliance.status, "missing_in_order", "structured compliance");
  const frozen = Object.freeze({ kind: "armour_group", side: "zsu", symbolCompliance: "missing_in_order" });
  assertPlaceholder(R.renderTacticalSymbolSvg(frozen), "Бронегруппа", "zsu", "frozen");
  assertEqual(frozen.symbolCompliance, "missing_in_order");
  for (const spec of [...Object.values(SANDBOX_LOGISTICS_DATA.symbols.reserves)]) {
    const svg = R.renderNakaz140SupportSvg(spec, { side: "rf" });
    assertNoCompliance(svg, "nested reserve symbol");
    assert(svg.includes("placeholder-label"), "nested reserve symbol");
  }
  const dark = R.renderUnitSvg("zvrez", { side: "rf", symbolTone: "dark_blue" });
  assert(dark.includes('data-symbol-tone="dark_blue"') && dark.includes("#003A8C"), "dark tone placeholder");
});

const BY_TYPE_NOTE = "знак за типом, не точна відповідність";
const BY_TYPE = {
  company_medical_post: ["6.10-002", "company"],
  food_point: ["6.8.5-018", null],
  company_supply_point: ["6.8.3-002", null],
  field_trains: ["6.8.5-005", "battalion"],
};

function assertByType(svg, code, echelon, context) {
  assert(svg.includes('data-order-code="' + code + '"'), context + " order code " + code);
  assertNoCompliance(svg, context);
  assert(!svg.includes("placeholder-label"), context + " not placeholder");
  if (echelon) {
    assert(svg.includes('class="echelon echelon-' + echelon + '"'), context + " echelon " + echelon);
    const eg = svg.split('class="echelon echelon-' + echelon + '"')[1].split("</g>")[0];
    const xs = new Set([...eg.matchAll(/<line x1="([^"]+)" y1="[^"]+" x2="([^"]+)"/g)].map((m) => m[1]));
    assertEqual(xs.size, echelon === "company" ? 1 : 2, context + " vertical echelon strokes");
  }
}

test("by-type medical and supply nodes render the order's signs and keep compliance internal", () => {
  for (const [key, [code, echelon]] of Object.entries(BY_TYPE)) {
    const resolved = R.resolveNakaz140SupportSign(key);
    assertEqual(resolved.orderCode, code, key);
    assertEqual(resolved.symbolCompliance.status, "by_type", key);
    assertEqual(resolved.symbolCompliance.note, BY_TYPE_NOTE, key);
    for (const side of ["zsu", "rf"]) {
      for (const fn of ["renderUnitSvg", "renderTacticalSymbolSvg", "renderNakaz140SupportSvg", "renderVehicleSvg"]) {
        const context = fn + " " + key + " " + side;
        assertByType(R[fn](key, { side }), code, echelon, context);
        const obj = { kind: key, side, symbolSpec: { status: "missing_in_renderer" } };
        assertByType(R[fn](obj), code, echelon, context + " object");
        assertEqual(obj.symbolCompliance.status, "by_type", context);
        assertEqual(obj.symbolCompliance.note, BY_TYPE_NOTE, context);
      }
    }
  }
  for (const [supplyType, code, frame] of [["food", "6.8.5-018", "pennant"], ["ammo", "6.8.3-002", "pennant"], ["fuel", "6.8.5-019", "pennant"]]) {
    const svg = R.renderTacticalSymbolSvg({ kind: "supply_point", supplyType, side: "zsu" });
    assert(svg.includes('data-order-code="' + code + '"'), supplyType);
    assertEqual(svg.includes("frame-pennant"), supplyType !== "food", supplyType + " frame " + frame);
  }
  const food = R.renderTacticalSymbolSvg("food_point", { side: "zsu" });
  const fg = food.split('class="glyph glyph-unit glyph-n140">')[1].split("</g>")[0];
  assertEqual(count(fg, /<line /g), 1, "food lower line");
  assertEqual(count(fg, /<path d="[^"]+ Z"/g), 1, "food closed crescent");
  assert(!R.renderTacticalSymbolSvg("6.8.5-018").includes('data-symbol-compliance="by_type"'), "direct food storage code is exact");
  const frozen = Object.freeze({ kind: "field_trains", side: "rf" });
  assertByType(R.renderUnitSvg(frozen), "6.8.5-005", "battalion", "frozen by-type");
});

test("default sandbox logistics network renders every node and carrier without throwing", () => {
  const scenario = buildSandboxScenario(createDefaultSandboxSetup());
  let total = 0;
  for (const side of ["zsu", "rf"]) {
    const net = getLogisticsNetwork(scenario, side, { phase: "deployment" });
    assert(net.nodes.length > 0, side + " has nodes");
    assert(net.carriers.length > 0, side + " has carriers");
    const nodes = net.nodes.map((o) => ["node", o]);
    const carriers = net.carriers.map((o) => ["carrier", o]);
    for (const [type, obj] of [...nodes, ...carriers]) {
      const context = side + " " + type + " " + obj.kind + " " + obj.id;
      const svg = R.renderTacticalSymbolSvg(obj, { size: 64 });
      const direct = R.renderNakaz140SupportSvg(obj, { size: 64 });
      for (const out of [svg, direct]) {
        assert(typeof out === "string" && out.startsWith("<svg"), context + " svg");
        assert(out.includes('data-affiliation="' + (side === "rf" ? "hostile" : "friendly") + '"'), context + " side");
      }
      if (Object.prototype.hasOwnProperty.call(MISSING, obj.kind)) {
        assertPlaceholder(svg, MISSING[obj.kind], side, context);
        assertEqual(obj.symbolCompliance, "missing_in_order", context + " object compliance");
      } else if (Object.prototype.hasOwnProperty.call(BY_TYPE, obj.kind)) {
        assertByType(svg, BY_TYPE[obj.kind][0], BY_TYPE[obj.kind][1], context);
        assertByType(direct, BY_TYPE[obj.kind][0], BY_TYPE[obj.kind][1], context);
        assertEqual(R.resolveNakaz140SupportSign(obj).symbolCompliance.status, "by_type", context);
      } else if (obj.symbol && obj.symbol.orderEntryId) {
        assert(svg.includes('data-order-code="' + obj.symbol.orderEntryId + '"'), context + " order sign");
      } else if (obj.kind === "platoon_position") {
        assert(svg.includes('data-unit-class="mechanized"'), context + " member unit sign");
      } else if (obj.kind === "company_vehicle") {
        assert(svg.includes("frame-circle"), context + " vehicle sign");
      }
      total += 1;
    }
    console.log("network " + side + ": " + net.nodes.length + " nodes, " + net.carriers.length + " carriers rendered");
    for (const [kind, symbol] of Object.entries(SANDBOX_LOGISTICS_DATA.symbols.reserves)) {
      const reserve = { kind, side, symbol: structuredClone(symbol) };
      assertPlaceholder(R.renderTacticalSymbolSvg(reserve), MISSING[kind], side, side + " reserve " + kind);
    }
  }
  assert(total > 0);
});

test("medical units use the quartered medical frame, not infantry diagonals", () => {
  const svg = R.renderUnitSvg("medical", { side: "zsu" });
  assert(svg.includes('data-order-code="6.10-002"'), "medical -> 6.10-002");
  assert(!svg.includes('data-unit-class="infantry"'), "not infantry");
  // две линии значка: вертикаль и горизонталь
  const glyph = svg.split('glyph-n140')[1] || "";
  assertEqual(count(glyph.split("</g>")[0], /<line /g), 2, "two divider lines");
  const viaRole = R.renderUnitSvg({ structureRole: "medical", unitClass: "infantry", side: "rf" });
  assert(viaRole.includes('data-order-code="6.10-002"'), "structureRole medical");
  assert(viaRole.includes('data-affiliation="hostile"'), "rf affiliation kept");
  assert(viaRole.includes("frame-hostile"), "hostile diamond frame");
  const bn = R.renderUnitSvg("6.10-002", { side: "zsu" });
  assert(bn.includes("echelon-battalion"), "battalion echelon marks");
});

test("supply units use the lower horizontal bar, not the transport wheel", () => {
  const svg = R.renderUnitSvg("supply", { side: "zsu" });
  assert(svg.includes('data-order-code="6.8.5-007"'), "supply sign");
  assert(!svg.includes("<circle"), "no wheel");
  const logistics = R.renderUnitSvg("logistics", { side: "zsu" });
  assert(logistics.includes('data-symbol-id="un_logistics"'), "logistics key unchanged");
});

test("equipment signs keep the transparent circle with side-coloured outline", () => {
  for (const code of ["6.10-013", "6.2.8-009"]) {
    const zsu = R.renderVehicleSvg(code, { side: "zsu" });
    const rf = R.renderVehicleSvg(code, { side: "rf" });
    const circle = /<circle[^>]*class="frame frame-[^"]*frame-circle"[^>]*>/.exec(zsu);
    assert(circle && circle[0].includes('fill="none"'), code + " transparent circle");
    assert(zsu.includes("#0055CC"), code + " blue");
    assert(rf.includes("#CC1111"), code + " red");
    assert(!zsu.includes("mobility-"), code + " no mobility amplifier");
  }
  const san = R.renderVehicleSvg("6.10-013", { side: "zsu" });
  assert(san.includes("<path d=\"M29.4 27.2"), "cross inside sanitary APC");
  assertEqual(R.renderVehicleSvg("ural_4320", { side: "zsu" }).includes("eq_truck"), true, "existing truck unchanged");
});

test("pennant points are white with side-coloured outline and their glyph", () => {
  const col = R.renderNakaz140SupportSvg("6.10-010", { side: "zsu" });
  assert(col.includes(">МЕР</text>"), "МЕР text");
  assert(col.includes("frame-pennant"), "pennant frame");
  assert(col.includes('fill="#FFFFFF"'), "white pennant");
  assert(col.includes("#0055CC"), "blue outline");
  const colRf = R.renderNakaz140SupportSvg("platoon_collection", { side: "rf" });
  assert(colRf.includes("#CC1111"), "red outline");
  assert(R.renderNakaz140SupportSvg("6.8.5-019").includes("L32 21.4 Z"), "funnel");
  assert(R.renderNakaz140SupportSvg("6.8.3-002").includes("C26.6 10.2 37.4 10.2 37.4 18.2"), "shell dome");
});

test("automobile platoon has wheel and platoon dots; repair unit has bracket glyph", () => {
  const ap = R.renderUnitSvg("6.8.5-003", { side: "zsu" });
  assert(ap.includes("<circle"), "wheel");
  assert(ap.includes("echelon-platoon"), "platoon dots");
  const rep = R.renderUnitSvg("maintenance", { side: "zsu" });
  assert(rep.includes('data-order-code="6.8.1-008"'), "maintenance -> repair sign");
  assertEqual(count(rep, /<path /g) >= 2, true, "two bracket curves");
  // Наказ №140, 6.8.1-008: )—( — выпуклости дуг обращены к линии, концы раскрыты наружу.
  for (const side of ["zsu", "rf"]) {
    const svg = R.renderUnitSvg("6.8.1-008", { side });
    const g = svg.split('class="glyph glyph-unit glyph-n140">')[1].split("</g>")[0];
    const line = /<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"/.exec(g);
    assert(line, side + " horizontal line");
    const [x1, y1, x2, y2] = line.slice(1).map(Number);
    assertEqual(y1, y2, side + " line is horizontal");
    const paths = [...g.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]);
    assertEqual(paths.length, 2, side + " two brackets");
    const bez = (p0, p1, p2, p3, t) => (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3 * p3;
    paths.forEach((d, i) => {
      const n = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
      assertEqual(n.length, 14, side + " bracket curve");
      const midX = n[6], midY = n[7];
      assertEqual(midY, y1, side + " bracket joined at middle");
      assertEqual(midX, i === 0 ? x1 : x2, side + " line meets bracket middle");
      assert(n[1] < y1 && n[13] > y1, side + " bracket spans above and below");
      const xs = [n[0], bez(n[0], n[2], n[4], n[6], 0.5), bez(n[6], n[8], n[10], n[12], 0.5), n[12]];
      if (i === 0) assert(xs.every((x) => x < midX), side + " left bracket is )");
      else assert(xs.every((x) => x > midX), side + " right bracket is (");
    });
  }
});

test("dark_blue tone is supported", () => {
  const u = R.renderNakaz140SupportSvg("6.10-002", { side: "zsu", symbolTone: "dark_blue" });
  assert(u.includes('data-symbol-tone="dark_blue"') && u.includes("#4FB3E8"), "unit tone");
  const c = R.renderNakaz140SupportSvg("6.10-013", { side: "zsu", symbolTone: "dark_blue" });
  assert(c.includes("#003A8C") && c.includes('fill="none"'), "circle tone");
});

function crewMark(svg) {
  const m = /<g class="echelon echelon-(?:crew|team)"[^>]*>(.*?)<\/g>/.exec(svg);
  return m ? m[1] : null;
}

test("sub-squad echelons take precedence over soldier count", () => {
  assertEqual(R.getSquadMinimumSoldiers(), 7);
  for (const side of ["zsu", "rf"]) {
    for (const echelon of ["team", "crew", "fireteam", "fire_team", "fire-team", "weapon_crew", "uav_crew", "vehicle_crew", "обслуга", "11"]) {
      const unit = { unitClass: "infantry", side, echelon, soldierCount: 12 };
      const svg = R.renderUnitSvg(unit);
      const mark = crewMark(svg);
      assert(mark, side + " crew mark for " + echelon);
      assertEqual(count(svg, /class="echelon /g), 1, echelon + " one echelon");
      const c = /<circle cx="([^"]+)" cy="([^"]+)" r="([^"]+)" fill="none"/.exec(mark);
      const l = /<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"/.exec(mark);
      assert(c && l, echelon + " open circle and diagonal");
      assert(Number(l[1]) < Number(c[1]) - Number(c[3]) && Number(l[3]) > Number(c[1]) + Number(c[3]), "diagonal extends beyond circle");
      assert(Number(l[2]) > Number(l[4]), "diagonal rises from left to right");
      assertEqual(R.resolveUnitSymbol(unit).echelonCode, "11", echelon + " code");
    }
    for (const echelon of ["squad", "section", "platoon", "company", "battalion"]) {
      const svg = R.renderUnitSvg({ unitClass: "infantry", side, echelon, soldierCount: 3 });
      assertEqual(crewMark(svg), null, echelon + " explicit echelon");
      assert(svg.includes('class="echelon echelon-' + echelon + '"'), echelon);
    }
    assertEqual(crewMark(R.renderUnitSvg({ unitClass: "infantry", side, echelon: "crew" }, { echelon: "platoon" })), null, "option overrides unit");
  }
});

test("without an echelon, fewer than seven soldiers gives the crew mark", () => {
  const people = (n) => Array.from({ length: n }, (_, i) => ({ id: "s" + i }));
  for (const side of ["zsu", "rf"]) {
    for (const n of [1, 3, 6, 7, 8, 9]) {
      const small = n < 7;
      const units = [
        { unitClass: "infantry", side, soldiers: people(n) },
        { unitClass: "infantry", side, personnel: { current: n } },
        { unitClass: "infantry", side, personnelCount: n },
        { unitClass: "infantry", side, role: "uav_crew", soldiers: people(n) },
      ];
      for (const u of units) {
        assertEqual(Boolean(crewMark(R.renderUnitSvg(u))), small, side + " count " + n);
        const d = buildUnitSymbolDescriptor(u);
        assertEqual(d.echelon, small ? "crew" : "squad", side + " map layer count " + n);
        assertEqual(Boolean(crewMark(d.buildSvg())), small, side + " map layer svg " + n);
      }
      const det = { unitClass: "infantry", side, isDetachment: true, echelon: "squad", soldiers: people(n) };
      const svg = R.renderUnitSvg(det);
      assertEqual(Boolean(crewMark(svg)), small, side + " detachment " + n);
      if (!small) assert(svg.includes('class="echelon echelon-squad"'), "full detachment remains squad");
    }
    assertEqual(crewMark(R.renderUnitSvg({ unitClass: "infantry", side })), null, "unknown size unchanged");
    for (const role of ["fire_team", "weapon_crew", "uav_crew", "vehicle_crew"]) {
      assert(crewMark(R.renderTacticalSymbolSvg({ kind: "unit", unitClass: "infantry", role, side })), role);
    }
  }
});

test("sub-squad placeholders and support signs carry the crew mark", () => {
  for (const side of ["zsu", "rf"]) {
    for (const [key, label] of Object.entries(MISSING)) {
      for (const fn of ["renderUnitSvg", "renderTacticalSymbolSvg", "renderNakaz140SupportSvg", "renderVehicleSvg"]) {
        const obj = { kind: key, side, soldiers: [{ id: 1 }, { id: 2 }, { id: 3 }] };
        const svg = R[fn](obj);
        assert(crewMark(svg), fn + " " + key);
        assert(svg.includes("<title>" + label + "</title>") && svg.includes(">" + label + "</text>"), fn + " " + key + " label");
        assertNoCompliance(svg, fn + " " + key);
        assertEqual(obj.symbolCompliance, "missing_in_order");
        assertEqual(crewMark(R[fn]({ kind: key, side, soldierCount: 7 })), null, fn + " full squad reserve");
      }
    }
    const group = { kind: "zvrez_company", side, members: [
      { unitClass: "infantry", personnelCount: 3 }, { unitClass: "infantry", personnelCount: 3 },
    ] };
    assert(crewMark(R.renderTacticalSymbolSvg(group)), "reserve members summed");
    group.members.push({ unitClass: "infantry", personnelCount: 3 });
    assertEqual(crewMark(R.renderTacticalSymbolSvg(group)), null, "larger reserve");

    const refs = [
      { unitClass: "medical" }, { unitClass: "supply" }, { kind: "company_medical_post" },
      { kind: "food_point" }, { kind: "company_supply_point" }, { kind: "field_trains" },
    ];
    for (const ref of refs) {
      for (const size of [{ echelon: "fire_team" }, { personnelCount: 4 }]) {
        const obj = { ...ref, side, ...size };
        for (const fn of ["renderUnitSvg", "renderTacticalSymbolSvg", "renderNakaz140SupportSvg"]) {
          const svg = R[fn](obj);
          assert(crewMark(svg), fn + " support " + JSON.stringify(ref) + " " + JSON.stringify(size));
          assertEqual(count(svg, /class="echelon /g), 1, "one support echelon");
          assertNoCompliance(svg, fn + " support");
        }
      }
    }
    const node = { kind: "platoon_position", side, personnelCount: 2, symbol: { status: "member_unit", unitClass: "mechanized" } };
    assert(crewMark(R.renderTacticalSymbolSvg(node)), "network member unit");
    assertEqual(crewMark(R.renderVehicleSvg({ profileId: "bmp2", side })), null, "individual vehicle unchanged");
  }
});

test("no banned abbreviation and no randomness in renderer", () => {
  const src = readFileSync(new URL("../src/nato_symbol_renderer.js", import.meta.url), "utf8");
  assert(!src.includes("\u0411\u0420\u041e"), "banned abbreviation");
  assert(!src.includes("Math.random"), "no Math.random");
});

const summary = summarize();
for (const r of summary.results) {
  console.log((r.ok ? "PASS  " : "FAIL  ") + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "      " + l).join("\n"));
}
console.log("nakaz140_logistics_signs: " + summary.passed + "/" + summary.total + " passed, " + summary.failed + " failed");
process.exit(summary.failed ? 1 : 0);
