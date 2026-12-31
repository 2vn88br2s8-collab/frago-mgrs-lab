// Знаки медицинского и логистического обеспечения по Наказу №140.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as R from "../src/nato_symbol_renderer.js";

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
  for (const kind of ["company_medical_post", "food_point", "field_trains"]) {
    assertEqual(R.resolveNakaz140SupportSign({ kind }), null, kind);
  }
  for (const role of ["zvrez_company", "armour_company"]) {
    assertEqual(R.resolveNakaz140SupportSign({ kind: role }), null, role);
  }
  let threw = false;
  try { R.renderNakaz140SupportSvg({ kind: "food_point" }); } catch { threw = true; }
  assert(threw, "unknown sign throws instead of substituting");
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
