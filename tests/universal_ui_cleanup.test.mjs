// tests/universal_ui_cleanup.test.mjs — UI без привязки к конкретному району.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cameraTargetToLatLon, resolvePointUtm } from "../ui/tactical_panels.js";
import { DEFAULT_CAMPAIGN_STAGES } from "../ui/mgrs_menu_mdmp.js";
import UI_DISPLAY_PARAMS from "../data/ui_display_params.json" with { type: "json" };
import ENGINE_AREA_DEFAULTS from "../data/engine_area_defaults.json" with { type: "json" };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uiDir = path.join(ROOT, "ui");
const files = fs.readdirSync(uiDir).filter((f) => f.endsWith(".js") && !f.startsWith("radial_menu"));
const place = /Гостомел|Hostomel|HOSTOMEL|hostomel|Часів|Chasiv|chasiv/;
const zoneLit = /\bzone:\s*36\b|\b36U\b|utmToLatLon\(\s*36\s*,/;
const hem = /\?\?\s*"N"|\|\|\s*"N"|===\s*"S"\s*\?\s*"S"\s*:\s*"N"/;
const hits = [];
for (const f of files) {
  const lines = fs.readFileSync(path.join(uiDir, f), "utf8").split(/\n/);
  lines.forEach((line, i) => {
    if (place.test(line) || zoneLit.test(line) || hem.test(line)) hits.push(f + ":" + (i + 1) + " " + line.trim());
  });
}
assert.equal(hits.length, 0, "привязка к району в ui: " + hits.join(" | "));

const south = resolvePointUtm({ lat: -33.86, lon: 151.21 });
assert.equal(south.hemisphere, "S", "южная широта даёт S");
const unknown = resolvePointUtm({ eastingM: 500000, northingM: 6200000, zone: 37 });
assert.equal(unknown.hemisphere, null, "без полушария не подставляется N");
assert.equal(cameraTargetToLatLon({ x: 300000, y: 5500000 }), null, "UTM без зоны и полушария не считается");
const known = cameraTargetToLatLon({ x: 334000, y: 6250000, zone: 56, hemisphere: "S" });
assert(known && known.lat < 0, "известное южное полушарие сохраняется: " + JSON.stringify(known));

assert.deepEqual(DEFAULT_CAMPAIGN_STAGES.map((s) => s.id), UI_DISPLAY_PARAMS.campaignStages.map((s) => s.id));
assert(DEFAULT_CAMPAIGN_STAGES.every((s) => !/hostomel|Гостомел/i.test(s.id + s.nameRu)));
assert(ENGINE_AREA_DEFAULTS.defaultUnitAnchors.zsu.lat);
const app = fs.readFileSync(path.join(uiDir, "mgrs_app.js"), "utf8");
assert(app.includes("ENGINE_AREA_DEFAULTS.defaultUnitAnchors"), "якоря берутся из данных");
assert(!app.includes("HOSTOMEL_AO_REFERENCE_POINTS"));
const qb = fs.readFileSync(path.join(uiDir, "quick_battle_modal.js"), "utf8");
assert(qb.includes("UI_DISPLAY_PARAMS.sectorLabelPlacement"));
assert(app.includes("Заявка на эвакуацию создана — назначьте транспорт во вкладке «Логистика»"), "новая формулировка заявки на эвакуацию");
assert(!app.includes("Медмашина выедет со следующего хода"), "старая формулировка убрана");
assert(app.includes("replace(/") && app.includes(".+$/"), "повторная точка после reasonRu не добавляется");
const sample = "точка вне района операции.";
assert.equal(String(sample).replace(/\.+$/, "") + ".", "точка вне района операции.");
console.log("PASS  universal UI cleanup");
