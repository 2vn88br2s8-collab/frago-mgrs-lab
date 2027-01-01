import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const hud = read("../ui/hud_next.js");
const app = read("../ui/mgrs_app.js");
const routePicker = read("../ui/route_picker_ui.js");

const checks = [
  ["eight workspaces", ["overview", "force", "intel", "command", "comms", "logistics", "analytics", "settings"].every((id) => hud.includes(`["${id}",`))],
  ["side-scoped intelligence", hud.includes("app.getIntelView?.(playerSide())") && !hud.includes("state().actualUnits")],
  ["controllability-filtered force list", hud.includes("app.isPlayerControllable?.(u)")],
  ["native fire target-selection flow", hud.includes('case "open-fire"') && hud.includes("app.beginFireTargetSelection?.(u.id)") && app.includes("beginFireTargetSelection,")],
  ["route workflow is available through native radial menu", hud.includes('case "open-route": openOrders(); break;') && routePicker.includes("function open(unit, dest, extra = {})")],
  ["native fog-of-war setter", hud.includes("app.setFowEnabled?.(") && app.includes("setFowEnabled,")],
  ["legacy HUD return path", hud.includes('case "legacy":') && hud.includes("hudNextReopen")],
  ["mobile workspace leaves keyboard navigation while closed", hud.includes("workspace.inert = mobilePanel && !panelOpen") && hud.includes('workspace.setAttribute("aria-hidden"')],
  ["Escape closes mobile workspace and restores focus", hud.includes('ev.key !== "Escape"') && hud.includes(".focus();")],
  ["visible keyboard focus indicator", read("../ui/hud_next.css").includes("button:focus-visible")],
];

let failed = 0;
for (const [name, ok] of checks) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
}
console.log(`\n[hud_next_ui] ${checks.length - failed}/${checks.length} passed, ${failed} failed`);
assert.equal(failed, 0, "HUD Next integration contract failed");
