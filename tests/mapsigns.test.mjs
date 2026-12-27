// Тесты модуля тактических знаков (APP-6D / наказ № 140): данные, SIDC, SVG бойца и техники.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { suite, test, assert, assertEqual, assertThrows, summarize } from "./harness.mjs";
import * as R from "../src/nato_symbol_renderer.js";
import * as S from "../src/soldier_model.js";
import * as P from "../src/physics_model.js";
import { createRng } from "../src/rng.js";

const SYMBOLS = JSON.parse(readFileSync(new URL("../data/nato_weapon_symbols.json", import.meta.url), "utf8"));
const RANKS = JSON.parse(readFileSync(new URL("../data/ranks_roles.json", import.meta.url), "utf8"));
const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));

const WEAPON_ENTITY = {
  rifle: "110100", lmg: "110201", mmg: "110202", hmg: "110203", at_rocket_launcher: "111700",
  grenade_launcher: "110300", sniper_rifle: "110100", atgm: "111200", manpads: "111100", mortar: "111400", pistol: "110000",
};
const EQUIP_ENTITY = {
  ifv: "120101", apc: "120103", mbt: "120200", howitzer: "110900", gun: "110700", sp_howitzer: "110900", mortar: "111400", trench: "291000",
};

function xmlOk(svg) {
  // Минимальная проверка корректности XML: баланс тегов, кавычки атрибутов, отсутствие неэкранированных & и <.
  assert(svg.startsWith("<svg "), "starts with svg");
  assert(svg.endsWith("</svg>"), "ends with svg");
  const stack = [];
  const re = /<(\/?)([A-Za-z][\w-]*)((?:\s+[\w:-]+="[^"<>]*")*)\s*(\/?)>/g;
  let last = 0;
  let m;
  let count = 0;
  while ((m = re.exec(svg))) {
    const between = svg.slice(last, m.index);
    assert(!between.includes("<") && !between.includes(">"), "stray angle bracket");
    assert(!/&(?!amp;|lt;|gt;|quot;|apos;)/.test(between), "unescaped ampersand");
    last = m.index + m[0].length;
    count++;
    if (m[1] === "/") {
      assertEqual(stack.pop(), m[2], "closing tag");
    } else if (m[4] !== "/") {
      stack.push(m[2]);
    }
  }
  assertEqual(svg.slice(last), "", "trailing content");
  assertEqual(stack.length, 0, "unclosed tags");
  assert(count > 2, "has elements");
}

export function run() {
  suite("mapsigns");

  test("Данные: standard и подписи сохранены для совместимости", () => {
    assertEqual(SYMBOLS.standard, "NATO_APP6_T40");
    assertEqual(SYMBOLS.equipmentClasses.ifv.labelRu, "БМП");
    assertEqual(SYMBOLS.equipmentClasses.apc.labelRu, "БТР");
    assertEqual(SYMBOLS.equipmentClasses.mbt.labelRu, "Танк");
    assertEqual(SYMBOLS.equipmentClasses.howitzer.labelRu, "Гаубица (буксируемая)");
    assertEqual(SYMBOLS.weaponClasses.mmg.symbolKey, "mg");
  });

  test("Классы оружия: проверенные entityCode, 20-значный SIDC, векторная геометрия", () => {
    for (const [cls, ent] of Object.entries(WEAPON_ENTITY)) {
      const c = SYMBOLS.weaponClasses[cls];
      assert(c, "class " + cls);
      assertEqual(c.entityCode, ent, cls);
      assertEqual(c.symbolSet, "15", cls);
      assert(/^[0-9]{20}$/.test(c.sidcEquipment), cls + " sidc");
      assertEqual(R.parseSidc(c.sidcEquipment).entityCode, ent, cls);
      assert(/^[0-9]{20}$/.test(c.legacySidcEquipment), cls + " legacy");
      assert(c.geometry && c.geometry.viewBox === "0 0 64 64" && c.geometry.primitives.length > 0, cls + " geometry");
      const s = R.resolveWeaponSymbol(cls, { affiliation: "hostile" });
      assertEqual(s.entityCode, ent, cls);
      assertEqual(s.sidc.length, 20, cls);
      assertEqual(s.sidcEquipment, s.sidc, cls);
      assertEqual(s.affiliation, "hostile", cls);
    }
    assertEqual(SYMBOLS.weaponClasses.sniper_rifle.sidcStatus, "assumption");
    assertEqual(SYMBOLS.weaponClasses.pistol.sidcStatus, "assumption");
    assertEqual(SYMBOLS.weaponClasses.lmg.sizeClass, "light");
    assertEqual(SYMBOLS.weaponClasses.mmg.sizeClass, "medium");
    assertEqual(SYMBOLS.weaponClasses.hmg.sizeClass, "heavy");
  });

  test("Конкретные weaponId разрешаются, rpg7_pg7vl имеет отдельную подпись", () => {
    for (const [id, w] of Object.entries(SYMBOLS.weapons)) {
      const s = R.resolveWeaponSymbol(id);
      assertEqual(s.weaponId, id);
      assertEqual(s.weaponClass, w.weaponClass, id);
      assertEqual(s.symbolKey, SYMBOLS.weaponClasses[w.weaponClass].symbolKey, id);
    }
    assertEqual(R.resolveWeaponSymbol("rpg7_pg7vl").labelRu, "РПГ-7В (ПГ-7ВЛ)");
    assertEqual(R.resolveWeaponSymbol("rpg7").labelRu, "РПГ-7В");
    assertThrows(() => R.resolveWeaponSymbol("no_such_weapon"));
  });

  test("Техника и тяжёлое вооружение: entityCode, подвижность, профили", () => {
    for (const [cls, ent] of Object.entries(EQUIP_ENTITY)) {
      const s = R.resolveEquipmentSymbol(cls);
      assertEqual(s.entityCode, ent, cls);
      assertEqual(s.sidc.length, 20, cls);
      assert(s.geometry.primitives.length > 0, cls + " geometry");
    }
    assertEqual(R.resolveEquipmentSymbol("sp_howitzer").mobilityCode, "33");
    assertEqual(R.parseSidc(R.resolveEquipmentSymbol("sp_howitzer").sidc).mobilityCode, "33");
    assertEqual(R.resolveEquipmentSymbol("ifv").mobilityCode, "33");
    assertEqual(R.resolveEquipmentSymbol("mbt").mobilityCode, "33");
    assertEqual(R.resolveEquipmentSymbol("apc").mobilityCode, "31");
    assertEqual(R.resolveEquipmentSymbol("trench").symbolSet, "25");
    assertEqual(R.resolveEquipmentSymbol("trench").sidcStatus, "assumption");
    const aliases = { bmp2: "ifv", btr80: "apc", t72b: "mbt", d30: "howitzer", trench: "trench" };
    for (const [pid, key] of Object.entries(aliases)) assertEqual(R.resolveEquipmentSymbol(pid).symbolKey, key, pid);
    for (const pid of Object.keys(PROFILES.profiles)) {
      const s = R.resolveEquipmentSymbol(pid);
      assert(s && s.sidc.length === 20, "profile " + pid);
    }
    for (const pid of ["bmp2", "btr80", "t72b", "d30", "trench"]) {
      const ent = P.createPhysicalEntity({ profileId: pid });
      assertEqual(R.resolveEquipmentSymbol(ent).symbolKey, ent.mapSymbol.symbolKey, pid);
      assertEqual(ent.mapSymbol.sidcEquipment.length, 20, pid);
    }
  });

  test("SIDC: roundtrip, принадлежность, строгая проверка", () => {
    for (const aff of R.AFFILIATIONS) {
      const sidc = R.buildSidc({ affiliation: aff, symbolSet: "15", entityCode: "120200", mobilityCode: "33" });
      assertEqual(sidc.length, 20, aff);
      const p = R.parseSidc(sidc);
      assertEqual(p.affiliation, aff);
      assertEqual(p.entityCode, "120200");
      assertEqual(p.mobilityCode, "33");
      assertEqual(R.buildSidc({ affiliation: p.affiliation, symbolSet: p.symbolSet, entityCode: p.entityCode, mobilityCode: p.mobilityCode, status: p.status }), sidc);
    }
    assertEqual(R.buildSidc({ affiliation: "friendly", entityCode: "110100" }).slice(2, 4), "03");
    assertEqual(R.buildSidc({ affiliation: "hostile", entityCode: "110100" }).slice(2, 4), "06");
    assertEqual(R.buildSidc({ affiliation: "neutral", entityCode: "110100" }).slice(2, 4), "04");
    assertEqual(R.buildSidc({ affiliation: "unknown", entityCode: "110100" }).slice(2, 4), "01");
    assertThrows(() => R.parseSidc("123"));
    assertThrows(() => R.parseSidc("1003150000110100000X"));
    assertThrows(() => R.parseSidc(10031500001101000000));
    assertThrows(() => R.buildSidc({ entityCode: "1101" }));
    assertThrows(() => R.buildSidc({ affiliation: "ally", entityCode: "110100" }));
    assertEqual(R.normalizeAffiliation("zsu"), "friendly");
    assertEqual(R.normalizeAffiliation("rf"), "hostile");
  });

  test("Боец: знак по оружию в руках, смена оружия меняет знак", () => {
    for (const billetId of Object.keys(RANKS.billets)) {
      const s = S.createSoldier({ side: "zsu", billetId, rng: createRng(5) });
      const sym = R.resolveWeaponSymbol(s);
      assertEqual(sym.weaponId, s.equipment.primaryWeapon.weaponId, billetId);
      assertEqual(sym.symbolKey, s.mapSymbol.symbolKey, billetId);
    }
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", rng: createRng(1) });
    const before = R.renderSoldierSvg(s);
    assertEqual(R.resolveWeaponSymbol(s).weaponClass, "rifle");
    S.setPrimaryWeapon(s, "pkm");
    const after = R.renderSoldierSvg(s);
    assertEqual(R.resolveWeaponSymbol(s).weaponClass, "mmg");
    assert(before !== after, "svg changes with weapon");
    assert(after.includes('data-symbol-id="wp_mmg"'), after.slice(0, 200));
    S.setPrimaryWeapon(s, "stugna");
    assert(R.renderSoldierSvg(s).includes('data-symbol-id="wp_atgm"'));
    const cur = R.resolveWeaponSymbol({ ...s, currentWeapon: "svd" });
    assertEqual(cur.weaponId, "svd", "currentWeapon has priority");
  });

  test("Боец: цвета ЗСУ / РФ, neutral / unknown, без имён и портретов", () => {
    const z = S.createSoldier({ side: "zsu", billetId: "rifleman", rng: createRng(2) });
    const r = S.createSoldier({ side: "rf", billetId: "rifleman", rng: createRng(2) });
    const zs = R.renderSoldierSvg(z);
    const rs = R.renderSoldierSvg(r);
    assert(zs.includes("#80E0FF") && zs.includes("#005599") && zs.includes("frame-friendly"), "zsu colors");
    assert(rs.includes("#FF8080") && rs.includes("#990000") && rs.includes("frame-hostile"), "rf colors");
    assert(R.renderSoldierSvg(z, { affiliation: "neutral" }).includes("#AAFFAA"));
    assert(R.renderSoldierSvg(z, { affiliation: "unknown" }).includes("#FFFF80"));
    assert(R.renderSoldierSvg(z, { affiliation: "suspect" }).includes("stroke-dasharray"));
    for (const svg of [zs, rs]) {
      for (const secret of [z.surname, z.firstName, z.patronymic, z.callsign, z.fullName, z.shortName, r.surname, r.callsign, r.fullName]) {
        if (secret) assert(!svg.includes(secret), "svg must not contain personal data");
      }
      assert(!/<image/i.test(svg), "no portraits");
    }
    xmlOk(zs);
    xmlOk(rs);
  });

  test("Боец: маркеры ранения / TCCC и медика", () => {
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", rng: createRng(4) });
    assert(!R.renderSoldierSvg(s).includes("data-marker="), "healthy: no marker");
    S.inflictWound(s, { severity: "light" });
    assert(R.renderSoldierSvg(s).includes('data-marker="wounded"'), "light -> wounded");
    S.inflictWound(s, { severity: "moderate" });
    assert(R.renderSoldierSvg(s).includes('data-marker="wounded"'), "moderate -> wounded");
    S.inflictWound(s, { severity: "severe" });
    assertEqual(s.statuses.woundLevel, "severe");
    assert(R.renderSoldierSvg(s).includes('data-marker="critical"'), "severe -> critical");
    const dead = { ...s, statuses: { ...s.statuses, casualtyStatus: "dead" } };
    assert(R.renderSoldierSvg(dead).includes('data-marker="kia"'), "dead -> kia");
    assert(R.renderSoldierSvg(s, { woundMarker: "none" }).includes("marker-critical") === false);
    const medic = S.createSoldier({ side: "zsu", billetId: "platoon_medic", rng: createRng(4) });
    assert(R.renderSoldierSvg(medic).includes('data-marker="medic"'), "medic marker");
    assert(!R.renderSoldierSvg(s).includes('data-marker="medic"'), "rifleman no medic marker");
    assert(R.renderSoldierSvg(s, { medic: true }).includes('data-marker="medic"'));
    xmlOk(R.renderSoldierSvg(medic));
  });

  test("Техника: рамка принадлежности, амплификатор подвижности, heading, size, status", () => {
    const bmp = P.createPhysicalEntity({ profileId: "bmp2" });
    const z = R.renderVehicleSvg(bmp, { side: "zsu" });
    const r = R.renderVehicleSvg(bmp, { side: "rf" });
    assert(z.includes("frame-friendly") && z.includes("#80E0FF"), "zsu frame");
    assert(r.includes("frame-hostile") && r.includes("#FF8080"), "rf frame");
    assert(z.includes("mobility-tracked"), "ifv tracked");
    assert(R.renderVehicleSvg("btr80", { side: "zsu" }).includes("mobility-wheeled"), "apc wheeled");
    assert(R.renderVehicleSvg("sp_howitzer").includes("mobility-tracked"), "sp howitzer tracked");
    assert(R.renderVehicleSvg("d30").includes("mobility-towed"), "howitzer towed");
    assert(!R.renderVehicleSvg("bmp2", { showMobility: false }).includes("mobility-"));
    const turned = R.renderVehicleSvg("t72b", { headingDeg: 90 });
    assert(turned.includes("rotate(90)"), "heading");
    assert(R.renderVehicleSvg("t72b", { size: 128 }).includes('width="128"'));
    assert(R.renderVehicleSvg("t72b", { status: "destroyed" }).includes("status-destroyed"));
    assert(R.renderVehicleSvg("t72b", { status: "damaged" }).includes('data-sidc="' + R.resolveEquipmentSymbol("t72b", { status: "damaged" }).sidc + '"'));
    assertEqual(R.parseSidc(R.renderVehicleSvg("t72b", { side: "rf" }).match(/data-sidc="(\d{20})"/)[1]).affiliation, "hostile");
    for (const k of ["ifv", "apc", "mbt", "howitzer", "gun", "sp_howitzer", "mortar", "trench", "bmp2", "btr80", "t72b", "d30"]) {
      xmlOk(R.renderVehicleSvg(k, { side: "rf" }));
    }
    assert(R.renderTacticalSymbolSvg("bmp2").includes("frame-friendly"));
    assert(R.renderTacticalSymbolSvg("pkm", { side: "rf" }).includes("wp_mmg"));
  });

  test("SVG детерминирован и экранирует подписи", () => {
    const a = R.renderSoldierSvg("rpg7", { side: "zsu", headingDeg: 45, label: 'A&B <"x">' });
    const b = R.renderSoldierSvg("rpg7", { side: "zsu", headingDeg: 45, label: 'A&B <"x">' });
    assertEqual(a, b);
    assert(a.includes("A&amp;B &lt;&quot;x&quot;&gt;"), a);
    xmlOk(a);
    assertEqual(R.renderVehicleSvg("mbt", { headingDeg: 12.3456 }), R.renderVehicleSvg("mbt", { headingDeg: 12.3456 }));
    assertThrows(() => R.renderVehicleSvg("mbt", { size: -1 }));
    assertThrows(() => R.renderVehicleSvg("mbt", { headingDeg: "north" }));
  });

  test("Статическая проверка: нет Math.random и запрещённой аббревиатуры", () => {
    const files = ["../data/nato_weapon_symbols.json", "../src/nato_symbol_renderer.js", "./mapsigns.test.mjs"];
    const banned = "БР" + "О";
    for (const f of files) {
      const text = readFileSync(new URL(f, import.meta.url), "utf8");
      assert(!text.includes("Math." + "random("), f + " randomness");
      assert(!text.includes(banned), f + " banned abbreviation");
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
  console.log("mapsigns: " + passed + "/" + total + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
}
