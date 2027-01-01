import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { listGrantedHigherHqAssets, listBattleFireAssets } from "../src/battle_assets.js";
import {
  createHigherHqState, listHigherHqEngineering, getHigherHqEngineeringTemplate,
  requestHigherHqSupport, serializeHigherHqState, deserializeHigherHqState,
} from "../src/higher_hq_reserves.js";

// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; all higher-HQ grants are disabled
const catalog = JSON.parse(readFileSync(new URL("../data/orbat_catalog.json", import.meta.url), "utf8"));
const archive = JSON.parse(readFileSync(new URL("../data/higher_hq_catalog_archive.json", import.meta.url), "utf8"));
const reason = catalog.higherHqSupport.refusalReasonsRu.notInStructure;
const categories = ["fire", "recon", "engineering"];
const grantFor = (side) => ({ [side]: Object.fromEntries(categories.map((c) => [c, archive.entries.filter((e) => e.category === c).map((e) => e.id)])) });
const game = (grant) => ({ units: [], scenario: { higherHqSupport: grant } });
const frame = { zone: 56, hemisphere: "S", originEastingM: 330000, originNorthingM: 6250000 };

test("все категории выделений старшего начальника отключены для обеих сторон", () => {
  assert.match(reason, /нет в штате батальона/);
  for (const side of ["zsu", "rf"]) {
    for (const category of categories) {
      const ids = grantFor(side)[side][category];
      const grant = { [side]: { [category]: ids } };
      const locations = [
        game(grant),
        { higherHqSupport: grant },
        { sideTasks: { [side]: { higherHqSupport: grant } } },
        { sideProfiles: { [side]: { higherHqSupport: grant } } },
        { sandboxSetup: { higherHqSupport: grant } },
        { higherHqState: { higherHqSupport: grant } },
      ];
      for (const st of locations) {
        const g = listGrantedHigherHqAssets(st, side);
        assert.equal(g.granted, false);
        for (const c of categories) assert.deepEqual(g[c], []);
        assert.deepEqual(g.refusals.map((r) => [r.category, r.reasonRu]), [[category, reason]]);
        assert.equal(listBattleFireAssets(st, side).higherHqGranted, false);
      }
    }
  }
});

test("общие, пустые и неизвестные выделения ничего не дают", () => {
  for (const grant of [
    undefined, false, true, {}, [], { zsu: true }, { zsu: {} },
    { zsu: { engineering: [] } }, { zsu: { fire: true, recon: true, engineering: true } },
    { zsu: archive.entries.map((e) => e.id) },
    { zsu: { assets: archive.entries.map((e) => e.id) } },
    { zsu: { unknown: [archive.entries[0].id] } },
    { zsu: { fire: [{ id: "unknown_template" }], recon: ["unknown_template"], engineering: ["unknown_template"] } },
    { zsu: { enabled: false, engineering: grantFor("zsu").zsu.engineering } },
  ]) {
    const { refusals = [], ...assets } = listGrantedHigherHqAssets(game(grant), "zsu");
    assert.deepEqual(assets, { side: "zsu", granted: false, fire: [], recon: [], engineering: [] }, JSON.stringify(grant));
    for (const r of refusals) assert.equal(r.reasonRu, reason);
  }
});

test("состояние и запросы старшего начальника не сохраняют выданные средства", () => {
  for (const side of ["zsu", "rf"]) {
    const hq = createHigherHqState({ side, seed: 7, frame, scenario: game(grantFor(side)).scenario });
    assert.deepEqual(hq.engineeringSupport, []);
    assert.deepEqual(listHigherHqEngineering(hq), []);
    const restored = deserializeHigherHqState(serializeHigherHqState(hq));
    for (const e of archive.entries.filter((x) => x.category === "engineering")) {
      const got = getHigherHqEngineeringTemplate(restored, e.id);
      assert.equal(got.ok, false);
      assert.equal(got.reasonRu, reason);
    }
    for (const type of ["higher_fire_salvo", "higher_recon", "higher_engineering"]) {
      const res = requestHigherHqSupport(restored, { type, target: { lat: -33.8688, lon: 151.2093 } });
      assert.equal(res.ok, false);
      assert.equal(res.reasonCode, "not_in_structure");
      assert.equal(res.reasonRu, reason);
    }
    assert.equal(restored.higherHq.requests.length, 0);
  }
  const empty = createHigherHqState({ side: "zsu", seed: 7, frame });
  assert.equal(empty.higherHqSupport, undefined);
  assert.deepEqual(listHigherHqEngineering(empty), []);
});

test("прежние средства сохранены только в неактивном архиве, который игра не читает", () => {
  assert.deepEqual(archive.entries.map((e) => e.id), [
    "brigade_155_battery", "brigade_mlrs_section", "brigade_uav", "brigade_rtr", "brigade_kbr",
    "brigade_pontoon_bridge_company", "brigade_mechanized_bridge_company", "brigade_western_bridge_layer_platoon",
  ]);
  assert.equal(archive.active, false);
  const active = JSON.stringify(catalog);
  assert.equal(catalog.brigadeEngineerSupport, undefined);
  for (const c of categories) assert.deepEqual(catalog.higherHqSupport.categories[c], { units: [] });
  for (const e of archive.entries) {
    assert.equal(e.active, false, e.id);
    assert.ok(e.composition && e.weaponsEquipment && e.descriptionRu && e.source, e.id);
    assert.ok(!active.includes(e.id), e.id);
  }
  const walk = (dir) => {
    for (const entry of readdirSync(new URL(dir, import.meta.url), { withFileTypes: true })) {
      const child = dir + entry.name;
      if (entry.isDirectory()) walk(child + "/");
      else if (entry.isFile()) {
        const text = readFileSync(new URL(child, import.meta.url));
        assert.equal(text.includes(Buffer.from("higher_hq_catalog_archive")), false, child);
      }
    }
  };
  walk("../src/");
  walk("../ui/");
});
