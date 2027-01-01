// tests/real_fire_recon_assets.test.mjs — средства ОВгП и разведки, реально присутствующие в бою.
import { suite, test, assert, summarize } from "./harness.mjs";
import * as Q from "../src/quick_battle.js";
import * as PF from "../src/sandbox_personnel_factory.js";
import * as TE from "../src/turn_engine.js";
import { listBattleFireAssets, listBattleFireAssetChoices, listBattleReconAssets } from "../src/battle_assets.js";
import { listObserverCandidates } from "../ui/mgrs_coa_istar_ui.js";
import * as FireUI from "../ui/fire_mission_ui.js";
import { offsetMeters } from "../src/mgrs.js";
import fs from "node:fs";

function poligon() {
  const setup = Q.createDefaultSandboxSetup({ seed: 20220224 });
  const sc = PF.buildSandboxScenarioWithPersonnel(setup);
  const gs = TE.createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  return gs;
}
const cyr = (s) => /[А-Яа-яЁёІіЇїЄє]/.test(String(s));

suite("real fire and recon assets");

test("в списке только средства из состава боя, сгруппированные по батарее и взводу", () => {
  const gs = poligon();
  for (const side of ["zsu", "rf"]) {
    const res = listBattleFireAssets(gs, side);
    const ids = res.assets.map((a) => a.batteryId).sort();
    const real = gs.fireSupport.batteries.filter((b) => b.side === side).map((b) => b.id).sort();
    assert(JSON.stringify(ids) === JSON.stringify(real), side + ": " + ids + " vs " + real);
    for (const a of res.assets) {
      const src = gs.units.find((u) => u.id === a.unitId);
      assert(src && src.side === side, "источник средства есть в бою");
    }
    assert(res.groups.length === 1, side + ": одна миномётная батарея, групп " + res.groups.length);
    assert(res.groups[0].sections.length === 2, "два взвода в батарее");
    assert(res.higherHqGranted === false && !res.assets.some((a) => a.higherHq), "средства старшего начальника не выданы");
    assert(!res.assets.some((a) => /155|152|РСЗО/.test(a.nameRu)), "нет каталожных средств");
  }
});

test("батарея без своего подразделения в бою не показывается; чужая сторона не видна", () => {
  const gs = poligon();
  gs.fireSupport.batteries.push({ id: "zsu_phantom", side: "zsu", assetId: "howitzer_152", nameRu: "Гаубицы 152 мм", sourceUnitId: "zsu_missing", ammo: { he: 10 }, position: gs.fireSupport.batteries[0].position });
  const res = listBattleFireAssets(gs, "zsu");
  assert(!res.assets.some((a) => a.id === "zsu_phantom"), "фантомная батарея скрыта");
  assert(res.assets.every((a) => !String(a.id).startsWith("rf_")), "нет средств противника");
  const rf = listBattleFireAssets(gs, "rf");
  assert(rf.assets.every((a) => String(a.id).startsWith("rf_")), "РФ видит только свои");
  const gone = gs.units.find((u) => u.id === "zsu_minbat1_pl2");
  gone.destroyed = true;
  for (const s of gone.soldiers || []) s.alive = false;
  const after = listBattleFireAssets(gs, "zsu");
  assert(!after.assets.some((a) => a.unitId === "zsu_minbat1_pl2"), "уничтоженный взвод не показывается");
});

test("статусы: доступно, нет боеприпасов, вне досягаемости — с русской причиной", () => {
  const gs = poligon();
  const b1 = gs.fireSupport.batteries.find((b) => b.id === "zsu_bty_1");
  const b2 = gs.fireSupport.batteries.find((b) => b.id === "zsu_bty_2");
  let res = listBattleFireAssets(gs, "zsu");
  assert(res.assets.every((a) => a.status === "available" && a.reasonRu === "Доступно"), JSON.stringify(res.assets.map((a) => [a.id, a.status, a.reasonRu])));
  b2.ammo = { he: 0, smoke: 0, illum: 0 };
  const far = offsetMeters(b1.position, 0, 30000);
  res = listBattleFireAssets(gs, "zsu", far);
  const a1 = res.assets.find((a) => a.id === "zsu_bty_1");
  const a2 = res.assets.find((a) => a.id === "zsu_bty_2");
  assert(a2.status === "no_ammo" && cyr(a2.reasonRu) && /боеприпас/i.test(a2.reasonRu), JSON.stringify(a2));
  assert(a1.status === "out_of_range" && /досягаемости/.test(a1.reasonRu), JSON.stringify(a1));
  const choices = listBattleFireAssetChoices(gs, "zsu", far);
  assert(choices.length === 2 && choices.every((c) => c.batteryId), "плоский список для панели");
});

test("средства разведки: только свои расчёты, взводы и наблюдатели со статусом", () => {
  const gs = poligon();
  for (const side of ["zsu", "rf"]) {
    const res = listBattleReconAssets(gs, side);
    assert(res.assets.length > 0, side + ": есть средства разведки");
    for (const a of res.assets) {
      const u = gs.units.find((x) => String(x.id) === a.id);
      assert(u && u.side === side, side + ": чужое средство " + a.id);
      assert(["available", "busy", "unavailable"].includes(a.status) && cyr(a.reasonRu), "статус и причина");
    }
    assert(res.assets.some((a) => a.kind === "recon_platoon"), "разведывательный взвод");
    assert(!res.dedicated.some((a) => /mr1_pl1_sq1/.test(a.id)), "механизированное отделение не средство разведки");
    assert(res.groups[0].id === "dedicated_recon" && res.groups[1].id === "observation_post", "разведка первой, наблюдательные посты отдельно");
    assert(res.groups[1].nameRu === "Наблюдательный пост (любое подразделение)", "название группы наблюдательных постов");
    assert(JSON.stringify(res.assets.map(a=>a.id)) === JSON.stringify([...res.dedicated, ...res.observationPosts].map(a=>a.id)), "порядок списка");
    const own = gs.units.filter(u => u.side === side).map(u => String(u.id)).sort();
    assert(JSON.stringify(res.assets.map(a=>a.id).sort()) === JSON.stringify(own), "все свои подразделения и только они");
  }
  const rzv = gs.units.find((u) => u.id === "zsu_rzv");
  rzv.destroyed = true;
  for (const s of rzv.soldiers || []) s.alive = false;
  const lost = listBattleReconAssets(gs, "zsu").assets.find((a) => a.id === "zsu_rzv");
  assert(lost && lost.status === "unavailable" && /выведено/.test(lost.reasonRu), JSON.stringify(lost));
});

test("выбор наблюдателя ISTAR: разведка, затем любые свои подразделения как наблюдательные посты", () => {
  const gs = poligon();
  const side = "zsu";
  const projected = gs.units.filter((u) => u.side === side).map((u) => ({ id: u.id, name: u.shortName || u.name }));
  const c = listObserverCandidates({ units: projected, uavs: [] });
  assert(c.length === projected.length && c[0].groupId === "dedicated_recon", "все свои подразделения, разведка первой");
  const squad = c.find((x) => /mr1_pl1_sq1/.test(x.id));
  assert(squad && squad.groupNameRu === "Наблюдательный пост (любое подразделение)", "отделение доступно как наблюдательный пост");
  const line = gs.units.find((u) => u.id === squad.id);
  gs.istarUi = { ...(gs.istarUi || {}), zones: [{ id: "z1", observerId: line.id }] };
  const busy = listBattleReconAssets(gs, side).observationPosts.find((a) => a.id === line.id);
  assert(busy.status === "busy" && /наблюдение/.test(busy.reasonRu), JSON.stringify(busy));
  line.destroyed = true;
  const lost = listBattleReconAssets(gs, side).observationPosts.find((a) => a.id === line.id);
  assert(lost.status === "unavailable" && /выведено/.test(lost.reasonRu), JSON.stringify(lost));
  const recon = listBattleReconAssets(gs, side).assets;
  const c2 = listObserverCandidates({ reconAssets: recon });
  assert(c2.length === recon.length, "переданный список средств используется");
  assert(!c2.some((x) => x.id.startsWith("rf_")), "нет противника");
});

test("заявка ОВгП и зоны огня показывают батареи и их взводы", () => {
  const gs = poligon();
  const batteries = listBattleFireAssetChoices(gs, "zsu");
  const htmls = [
    FireUI.renderFireMissionPanelHtml(FireUI.buildFireMissionPanelModel({ batteries })),
    FireUI.renderFireZoneSectionHtml(FireUI.buildFireZoneSectionModel({ batteries })),
  ];
  for (const html of htmls) {
    assert((html.match(/data-battery-group="/g) || []).length === 1, "один заголовок батареи");
    assert(html.includes("Миномётная батарея № 1"), "русское название батареи");
    assert((html.match(/Взвод: /g) || []).length === 2, "два взвода под батареей");
    assert(html.indexOf("data-battery-group=") < html.indexOf("data-fm-battery=") || html.indexOf("data-battery-group=") < html.indexOf("data-fz-battery="), "заголовок перед взводами");
    assert(html.includes("min-height:44px") && html.includes("max-width:100%"), "мобильная разметка");
  }
});

test("панели заявки ОВгП и зон огня берут список из средств боя", () => {
  const src = fs.readFileSync(new URL("../ui/fire_mission_ui.js", import.meta.url), "utf8");
  assert((src.match(/listBattleFireAssetChoices\(/g) || []).length === 2, "оба списка");
  assert(/Array\.isArray\(st0\.fireSupport\?\.batteries\)/.test(src), "список боя используется при наличии батарей");
});

const sum = summarize();
for (const x of sum.results) console.log((x.ok ? "PASS " : "FAIL ") + x.suite + " :: " + x.name + (x.ok ? "" : "\n  " + x.error));
console.log("Итого: " + sum.passed + "/" + sum.total);
process.exit(sum.failed ? 1 : 0);
