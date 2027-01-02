import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const hud = read("../ui/hud_next.js");
const app = read("../ui/mgrs_app.js");
const routePicker = read("../ui/route_picker_ui.js");
const roster = read("../ui/mgrs_card_roster.js");
const turnEngine = read("../src/turn_engine.js");

const checks = [
  ["eight workspaces", ["overview", "force", "intel", "command", "comms", "logistics", "analytics", "settings"].every((id) => hud.includes(`["${id}",`))],
  ["side-scoped intelligence", hud.includes("app.getIntelView?.(playerSide())") && !hud.includes("state().actualUnits")],
  ["ANALYTICS reads only the player-side casualty projection", hud.includes("report?.casualties?.bySide?.[side]") && app.includes("getAarReport,") && !hud.includes("bySide?.rf")],
  ["LOGISTICS uses the existing read-only dashboard projection", hud.includes("app.getLogisticsDashboard?.(playerSide())") && app.includes("readLogisticsDashboard(state, side)") && app.includes("getLogisticsDashboard:")],
  ["application cache token stays aligned with the unchanged HUD application module", read("../index.html").includes("ui/mgrs_app.js?v=20270101-r33")],
  ["unknown and empty numeric readings stay unknown", hud.includes('const finite = (v) => v == null || v === "" ? null') && hud.includes("Object.prototype.hasOwnProperty.call(counts, status)")],
  ["logistics request metrics exclude completed work", hud.includes('["pending", "assigned", "en_route", "executing"].includes(r.status)') && hud.includes('r.status !== "completed" && r.status !== "cancelled"')],
  ["COMMS reads live network and unit communication state", hud.includes("const network = s.commsNetwork || {}") && hud.includes("u.comms?.status") && hud.includes("u.comms?.jammed")],
  ["selected-unit summaries exclude non-controllable state", hud.includes("return unit && app.isPlayerControllable?.(unit) ? unit : null;")],
  ["controllability-filtered force list", hud.includes("app.isPlayerControllable?.(u)")],
  ["FORCE cards show player-side readiness and current selection", hud.includes("Личный состав ${personnel}") && hud.includes("БК ${pct(u.ammoPct)}") && hud.includes('aria-pressed="${String(state().selectedUnitId === u.id)}"')],
  ["FORCE search covers order, status, type and MGRS", hud.includes("statusOf(x), x.status, x.moraleState, x.type, x.role") && hud.includes("x.tacticalAction, x.order?.type, x.maneuverMode") && hud.includes("location(x)")],
  ["FORCE cards localize canonical morale statuses", hud.includes('import { MORALE_STATE_RU } from "../src/morale.js"') && hud.includes("MORALE_STATE_RU[status]")],
  ["native fire target-selection flow", hud.includes('case "open-fire"') && hud.includes("app.beginFireTargetSelection?.(u.id)") && app.includes("beginFireTargetSelection,")],
  ["COMMAND renders P0 and future phase synchronization across controllable units", hud.includes('new Map([[0, new Map()], [1, new Map()], ["conditional", new Map()]])') && hud.includes("triggerTurn - (Number.isInteger(s.turn) ? s.turn : 0)") && hud.includes("data-hn-open-unit") && hud.includes("P+${phase}") && hud.includes('phase === 0 ? "P0"')],
  ["COMMAND has an orders list and matrix view with mode-specific controls", hud.includes('data-hn-command-tab="orders"') && hud.includes('data-hn-command-tab="matrix"') && hud.includes("const commandContent = commandMode === \"matrix\"") && hud.includes("SELECTED UNIT / ORDERS")],
  ["COMMAND actions delegate to existing fire, maneuver and unit-orders workflows", hud.includes('category === "fire" || category === "maneuver"') && hud.includes('category === "actions"') && app.includes("openUnitOrdersPage,") && app.includes("initialInnerId = null")],
  ["matrix category controls toggle filters and restore all entries when cleared", hud.includes("commandFilters.has(category)") && hud.includes("commandFilters.delete(category)") && hud.includes("commandFilters.add(category)") && hud.includes("const visibleEntries = commandFilters.size")],
  ["phase synchronization table supports keyboard and horizontal scrolling", hud.includes('role="region" aria-label="Таблица синхронизации по фазам" tabindex="0"') && read("../ui/hud_next.css").includes(".hn-phase-scroll { max-width: 100%; overflow: auto;") && hud.includes('scope="col"') && hud.includes('scope="row"')],
  ["phase plan coordinates come from owned routes or known Intel contacts", app.includes("getUnitPhasePlanView: (unitId)") && app.includes('item?.contactLevel === "identified"') && app.includes('payload.type === "move"') && app.includes('payload.type === "fire_support" || payload.type === "smoke"') && !hud.includes("state().units.find((enemy)" )],
  ["phase table explains when enemy target coordinates remain unavailable", app.includes("Цель не подтверждена в доступной INTEL") && hud.includes("Координаты огневых целей показываются только при наличии в подтверждённом INTEL")],
  ["route workflow is available through native radial menu", hud.includes('case "open-route": openOrders(); break;') && routePicker.includes("function open(unit, dest, extra = {})")],
  ["next turn uses native pre-turn summary and terrain gate", hud.includes('case "next-turn":') && hud.includes("app.openPreTurnSummary?.()") && hud.includes("nativeEndTurnButton?.disabled") && hud.includes("Следующий ход недоступен: ожидается загрузка местности") && app.includes("openPreTurnSummary,")],
  ["native fog-of-war setter", hud.includes("app.setFowEnabled?.(") && app.includes("setFowEnabled,")],
  ["HUD Next hides legacy chrome while keeping native workflow containers mounted", read("../ui/hud_next.css").includes("body.hud-next-active .tt-root > .tt-topbar") && !read("../ui/hud_next.css").includes("body.hud-next-active .tt-root,")],
  ["native AAR remains interactive above HUD Next", read("../ui/hud_next.css").includes("body.hud-next-active .tt-root .tt-aar-modal { pointer-events:auto; }")],
  ["legacy HUD return path", hud.includes('case "legacy":') && hud.includes("hudNextReopen")],
  ["deferred HQ action is lifecycle-safe", hud.includes("const pendingTimers = new Set()") && hud.includes("schedule(() => openExisting") && hud.includes("for (const id of pendingTimers) window.clearTimeout(id)")],
  ["map-bound command workflows dismiss mobile workspace", hud.includes("function dismissPanelForMapAction()") && hud.includes('case "open-casevac"') && hud.includes('case "open-fire"') && hud.includes('case "open-logistics"')],
  ["native map, unit-sheet and overlay actions release mobile workspace", ['case "center":', 'case "layers":', 'case "hq":', 'function openUnitCard(', 'case "open-aar":', 'case "open-log":'].every((marker) => hud.includes(marker)) && (hud.match(/dismissPanelForMapAction\(\);/g) || []).length >= 8],
  ["mobile workspace leaves keyboard navigation while closed", hud.includes("workspace.inert = mobilePanel && !panelOpen") && hud.includes('workspace.setAttribute("aria-hidden"')],
  ["Escape closes mobile workspace and restores focus", hud.includes('ev.key !== "Escape"') && hud.includes(".focus();")],
  ["HUD Next stylesheet cache token is refreshed", read("../index.html").includes("ui/hud_next.css?v=20270101-r12")],
  ["HUD Next module cache token matches the mounted module", app.includes("./hud_next.js?v=20270101-r16")],
  ["HUD Next refresh keeps unchanged tab content mounted and preserves scroll", hud.includes("const nextContent = (renderers[active] || renderers.overview)()") && hud.includes("if (contentEl.innerHTML !== nextContent)") && hud.includes("contentEl.scrollTop = scrollTop")],
  ["selecting a FORCE unit does not force-open the mobile panel", !hud.includes('app.renderAll?.();\n      panelOpen = true;\n      render();')],
  ["mobile panel has explicit close controls with accessible state", hud.includes('data-hn="close-panel"') && hud.includes('case "close-panel": panelOpen = false') && hud.includes('panelToggle.setAttribute("aria-expanded", String(panelOpen))')],
  ["refresh preserves focus on command tabs and filters", hud.includes('"data-hn-command-tab", "data-hn-command-action"')],
  ["mobile landscape separates the workspace, dock and unit sheet", read("../ui/hud_next.css").includes("@media (max-width: 979px) and (orientation: landscape)") && read("../ui/hud_next.css").includes("grid-template-columns: repeat(3, minmax(0, 1fr))") && read("../ui/hud_next.css").includes("body.hud-next-active .tt-unit-sheet")],
  ["unit sheet has a direct collapse button", app.includes('q("sheetClose")?.addEventListener("click"') && app.includes("sheetClose.hidden = !state.sheetExpanded") && read("../index.html").includes('data-tt="sheetClose"')],
  ["radial defense sector is relabeled Actions without changing its command id", read("../ui/radial_menu.js").includes('id: "defense"') && read("../ui/radial_menu.js").includes('label: "Действия"')],
  ["captured radio and commander map each use a deterministic occupation roll", turnEngine.includes("captureRadiosAtOccupiedPositions(state, logEntries)") && turnEngine.includes("RADIO_CAPTURE_CHANCE = 0.5") && turnEngine.includes("COMMANDER_MAP_CAPTURE_CHANCE = 0.5") && turnEngine.includes('createRng(seed + "|commander-map")') && turnEngine.includes("buildCapturedCommanderMap(state, enemy, state.turn)") && !app.includes("capture_radio")],
  ["captured radio intel stays in its network and exposes commander echelon", read("../src/captured_radio.js").includes("if (net !== null && net !== cs.networkId) continue") && read("../src/captured_radio.js").includes("orbatEchelon: echelon")],
  ["captured commander map is player-side only and renders zones plus neighboring sections", app.includes("unit.side === playerSide && Array.isArray(unit.capturedMaps)") && app.includes("capturedIntel: true") && read("../ui/mgrs_map_layer.js").includes("marker.labelRu ?? marker.nameRu") && read("../ui/mgrs_map_layer.js").includes("sp.capturedIntel ? [7, 5] : []")],
  ["captured radio is persisted on the captor and shown for multiple stations", turnEngine.includes("captor.capturedRadio = [...prior, radio]") && roster.includes("if (Array.isArray(cr))") && roster.includes("Трофейные рации: активны")],
  ["selected FORCE card has a visible selected state", read("../ui/hud_next.css").includes('.hn-unit-row[aria-pressed="true"]')],
  ["periodic panel refresh does not re-announce all content", hud.includes('data-hn="content" aria-live="off"')],
  ["visible keyboard focus indicator", read("../ui/hud_next.css").includes("button:focus-visible")],
  ["collapsed mobile workspace is visually hidden", read("../ui/hud_next.css").includes("visibility: hidden;") && read("../ui/hud_next.css").includes(".hn-panel-open .hn-workspace { visibility: visible; }")],
  ["responsive breakpoints and reduced motion are defined", read("../ui/hud_next.css").includes("@media (max-width: 979px)") && read("../ui/hud_next.css").includes("@media (prefers-reduced-motion: reduce)")],
  ["viewport breakpoint changes update workspace accessibility immediately", hud.includes('const mobileViewport = window.matchMedia("(max-width: 979px)")') && hud.includes("mobileViewport.addEventListener?.(\"change\", onViewportChange)") && hud.includes("mobileViewport.removeEventListener?.(\"change\", onViewportChange)")],
  ["Escape handling is restricted to mobile workspace", hud.includes("!mobileViewport.matches")],
  ["entering mobile closes the workspace and safely moves focus", hud.includes("if (mobileViewport.matches)") && hud.includes("const focusWasInWorkspace = workspace?.contains(document.activeElement)") && hud.includes("if (focusWasInWorkspace) root.querySelector('[data-hn=\"toggle-panel\"]')?.focus();")],
  ["periodic refresh preserves focused workspace actions", hud.includes("let focusDescriptor = null") && hud.includes("peers[focusDescriptor.index]?.focus({ preventScroll: true })")],
  ["unit search preserves active IME composition", hud.includes("if (ev.isComposing) return;") && hud.includes('input.addEventListener("compositionend", updateFilter)')],
  ["delegated click handling tolerates non-Element event targets", hud.includes("const target = ev.target?.closest ? ev.target : ev.target?.parentElement") && hud.includes("if (!target?.closest) return;")],
];

let failed = 0;
for (const [name, ok] of checks) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
}
console.log(`\n[hud_next_ui] ${checks.length - failed}/${checks.length} passed, ${failed} failed`);
assert.equal(failed, 0, "HUD Next integration contract failed");
