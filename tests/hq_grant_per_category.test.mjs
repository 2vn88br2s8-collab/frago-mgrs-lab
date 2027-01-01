import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listGrantedHigherHqAssets, listBattleFireAssets } from "../src/battle_assets.js";
import {
  createHigherHqState, listHigherHqEngineering, getHigherHqEngineeringTemplate,
  requestHigherHqSupport, serializeHigherHqState, deserializeHigherHqState,
} from "../src/higher_hq_reserves.js";

const catalog = JSON.parse(readFileSync(new URL("../data/orbat_catalog.json", import.meta.url), "utf8"));
const templates = catalog.brigadeEngineerSupport.units;
const ids = (list) => list.map((x) => x.id);
const game = (grant) => ({ units: [], scenario: { higherHqSupport: grant } });
const frame = { zone: 56, hemisphere: "S", originEastingM: 330000, originNorthingM: 6250000 };

test("только инженерная категория не выделяет огонь и разведку", () => {
  const t = templates[0];
  const st = game({ zsu: { engineering: [t.id] } });
  const g = listGrantedHigherHqAssets(st, "zsu");
  assert.deepEqual(ids(g.engineering), [t.id]);
  assert.deepEqual(g.fire, []);
  assert.deepEqual(g.recon, []);
  assert.equal(g.granted, true);
  assert.equal(g.engineering[0].templateId, t.id);
  assert.equal(g.engineering[0].nameRu, t.name);
  assert.equal(listBattleFireAssets(st, "zsu").higherHqGranted, false);
  assert.equal(listGrantedHigherHqAssets(st, "rf").granted, false);
});

test("каждая категория выделяет только свои перечисленные идентификаторы", () => {
  const t = templates[1];
  const onlyFire = listGrantedHigherHqAssets(game({ zsu: { fire: ["brigade_mlrs_section"] } }), "zsu");
  // requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
  assert.deepEqual([ids(onlyFire.fire), ids(onlyFire.recon), ids(onlyFire.engineering)], [[], [], []]);
  assert.deepEqual(onlyFire.refusals.map((r) => r.reasonRu), [catalog.higherHqSupport.refusalReasonsRu.fire]);
  const onlyRecon = listGrantedHigherHqAssets(game({ zsu: { recon: ["brigade_rtr"] } }), "zsu");
  // requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
  assert.deepEqual([ids(onlyRecon.fire), ids(onlyRecon.recon), ids(onlyRecon.engineering)], [[], [], []]);
  assert.deepEqual(onlyRecon.refusals.map((r) => r.reasonRu), [catalog.higherHqSupport.refusalReasonsRu.recon]);
  const all = listGrantedHigherHqAssets(game({
    zsu: { fire: [{ id: "brigade_155_battery" }], recon: ["brigade_uav"], engineering: [t.id, t.id] },
  }), "zsu");
  // requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
  assert.deepEqual([ids(all.fire), ids(all.recon), ids(all.engineering)], [[], [], [t.id]]);
  assert.deepEqual(all.refusals.map((r) => r.category), ["fire", "recon"]);
});

test("общие, пустые, неизвестные и межкатегорийные выделения ничего не дают", () => {
  for (const grant of [
    undefined, false, true, {}, [], { zsu: true }, { zsu: {} },
    { zsu: { engineering: [] } }, { zsu: { fire: true, recon: true, engineering: true } },
    { zsu: { unknown: [templates[0].id] } },
    { zsu: { fire: [templates[0].id], recon: ["brigade_155_battery"], engineering: ["unknown_template", templates[0].root.id] } },
    { zsu: { enabled: false, engineering: [templates[0].id] } },
  ]) {
    const g = listGrantedHigherHqAssets(game(grant), "zsu");
    // requirement change 2027-01-01 06:16: higher-HQ grants outside the higher HQ structure are refused
    const { refusals = [], ...assets } = g;
    assert.deepEqual(assets, { side: "zsu", granted: false, fire: [], recon: [], engineering: [] }, JSON.stringify(grant));
    const expectedRefusals = grant && typeof grant === "object" && grant.zsu && typeof grant.zsu === "object" && grant.zsu.fire
      ? ["fire", "recon", "engineering"] : [];
    assert.deepEqual(refusals.map((r) => r.category).filter((c, i, all) => all.indexOf(c) === i), expectedRefusals, JSON.stringify(grant));
    for (const r of refusals) assert.ok(Object.values(catalog.higherHqSupport.refusalReasonsRu).includes(r.reasonRu));
  }
});

test("инженерные шаблоны учитывают допустимые стороны каталога", () => {
  for (const side of ["zsu", "rf"]) {
    const st = game({ [side]: { engineering: templates.map((t) => t.id) } });
    const expected = templates.filter((t) => t.allowedSides.includes(side)).map((t) => t.id);
    assert.deepEqual(ids(listGrantedHigherHqAssets(st, side).engineering), expected);
  }
});

test("состояние старшего начальника сохраняет выделенные инженерные шаблоны", () => {
  const t = templates[0];
  const scenario = game({ zsu: { engineering: [t.id] } }).scenario;
  const hq = createHigherHqState({ side: "zsu", seed: 7, frame, scenario });
  assert.deepEqual(hq.engineeringSupport, [t]);
  assert.deepEqual(ids(listHigherHqEngineering(hq)), [t.id]);
  const restored = deserializeHigherHqState(serializeHigherHqState(hq));
  assert.deepEqual(ids(listGrantedHigherHqAssets({ higherHqState: restored }, "zsu").engineering), [t.id]);

  const got = getHigherHqEngineeringTemplate(restored, t.id);
  assert.equal(got.ok, true);
  assert.deepEqual(got.template, t);
  got.template.name = "изменено";
  assert.equal(getHigherHqEngineeringTemplate(restored, t.id).template.name, t.name);
  const denied = getHigherHqEngineeringTemplate(restored, templates[1].id);
  assert.equal(denied.ok, false);
  assert.equal(denied.reasonCode, "not_granted");

  const fire = requestHigherHqSupport(restored, { type: "higher_fire_salvo", target: { lat: -33.8688, lon: 151.2093 } });
  const recon = requestHigherHqSupport(restored, { type: "higher_recon", target: { lat: -33.8688, lon: 151.2093 } });
  // requirement change 2027-01-01 06:16: higher-HQ grants outside the higher HQ structure are refused
  assert.equal(fire.reasonCode, "not_in_structure");
  assert.equal(fire.reasonRu, catalog.higherHqSupport.refusalReasonsRu.fire);
  // requirement change 2027-01-01 06:16: higher-HQ grants outside the higher HQ structure are refused
  assert.equal(recon.reasonCode, "not_in_structure");
  assert.equal(recon.reasonRu, catalog.higherHqSupport.refusalReasonsRu.recon);
  assert.equal(restored.higherHq.requests.length, 0);

  const empty = createHigherHqState({ side: "zsu", seed: 7, frame });
  assert.equal(empty.higherHqSupport, undefined);
  assert.deepEqual(listHigherHqEngineering(empty), []);
});

// requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
test("запросы огневой и разведывательной поддержки вне штата старшего начальника отклоняются", () => {
  const hq = createHigherHqState({
    side: "zsu", seed: 7, frame,
    higherHqSupport: { zsu: { fire: ["brigade_mlrs_section"], recon: ["brigade_rtr"] } },
  });
  for (const req of [
    { type: "higher_fire_salvo", assetId: "brigade_155_battery" },
    { type: "higher_fire_salvo" },
    { type: "higher_recon", assetId: "brigade_rtr" },
  ]) {
    const res = requestHigherHqSupport(hq, { ...req, target: { lat: -33.8688, lon: 151.2093 } });
    assert.equal(res.ok, false);
    assert.equal(res.reasonCode, "not_in_structure");
    assert.equal(res.reasonRu, catalog.higherHqSupport.refusalReasonsRu[req.type === "higher_fire_salvo" ? "fire" : "recon"]);
  }
  assert.equal(hq.higherHq.requests.length, 0);
});
