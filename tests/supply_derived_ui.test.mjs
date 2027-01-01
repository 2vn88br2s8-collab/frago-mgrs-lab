// tests/supply_derived_ui.test.mjs — производные плечи слоя «Маршруты снабжения».
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const layer = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
const ui = fs.readFileSync(path.join(ROOT, "ui/logistics_ui.js"), "utf8");

assert(layer.includes("leg.derived === true"), "производное плечо отличается по derived");
assert(layer.includes("const derived = leg.derived === true && !active"), "производное плечо не рисуется как активное");
assert(layer.includes("setLineDash([2, 7])"), "производное плечо пунктирное");
assert(layer.includes("возможная связь"), "подпись возможной связи на слое");
assert(app.includes("бледный пунктир — возможная связь"), "легенда называет возможную связь");
assert(ui.includes("listEligibleAssetsForTask"), "допустимые средства берутся из listEligibleAssetsForTask");
assert(!ui.includes("structuredClone"), "пробное клонирование убрано");
const rnd = ["Math", "random("].join(".");
assert(!layer.includes(rnd) && !ui.includes(rnd));
console.log("PASS  derived supply legs and eligible assets");
