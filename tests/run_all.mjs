import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as mgrs from "./mgrs.test.mjs";
import * as physics from "./physics.test.mjs";
import * as soldier from "./soldier.test.mjs";
import { summarize } from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

mgrs.run();
physics.run();
soldier.run();

const { results, passed, failed, total } = summarize();
let suite = "";
for (const r of results) {
  if (r.suite !== suite) { suite = r.suite; console.log(`\n[${suite}]`); }
  console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 4).map((l) => "        " + l).join("\n"));
}
console.log(`\n[core] Итого: ${passed}/${total} пройдено, ${failed} провалено`);

const specialists = [
  { name: "mapsigns", file: "./mapsigns.test.mjs" },
  { name: "personnel_toe", file: "./personnel_toe.test.mjs" },
  { name: "medmodel_tccc", file: "./medmodel_tccc.test.mjs" },
  { name: "mgrsphys_los", file: "./mgrsphys_los.test.mjs" },
  { name: "theater_soil_map", file: "./theater_soil_map.test.mjs" },
  { name: "squad_combat", file: "./squad_combat.test.mjs" },
  { name: "mgrs_map_layer", file: "./mgrs_map_layer.test.mjs" },
  { name: "dark_basemap", file: "./dark_basemap.test.mjs" },
  { name: "mgrs_card_roster", file: "./mgrs_card_roster.test.mjs" },
  { name: "mgrs_symbols_layer", file: "./mgrs_symbols_layer.test.mjs" },
  { name: "save_history", file: "./save_history.test.mjs" },
  { name: "mgrs_legend_tooltip", file: "./mgrs_legend_tooltip.test.mjs" },
  { name: "turn_engine", file: "./turn_engine.test.mjs" },
  { name: "maneuver_modes", file: "./maneuver_modes.test.mjs" },
  { name: "tccc_turn_bridge", file: "./tccc_turn_bridge.test.mjs" },
  { name: "victory", file: "./victory.test.mjs" },
  { name: "ai_commander", file: "./ai_commander.test.mjs" },
  { name: "fow_istar", file: "./fow_istar.test.mjs" },
  { name: "fire_support_engineering", file: "./fire_support_engineering.test.mjs" },
  { name: "comms_morale", file: "./comms_morale.test.mjs" },
  { name: "terrain_dem", file: "./terrain_dem.test.mjs" },
  { name: "unit_entity_sop", file: "./unit_entity_sop.test.mjs" },
  { name: "istar_logistics", file: "./istar_logistics.test.mjs" },
  { name: "aar_coa_mdmp", file: "./aar_coa_mdmp.test.mjs" },
  { name: "sensor_viz", file: "./sensor_viz.test.mjs" },
  { name: "sensor_fusion", file: "./sensor_fusion.test.mjs" },
  { name: "captured_radio", file: "./captured_radio.test.mjs" },
  { name: "engineering_viz", file: "./engineering_viz.test.mjs" },
  { name: "engineering_symbols", file: "./engineering_symbols.test.mjs" },
  { name: "squad_engineering", file: "./squad_engineering.test.mjs" },
  { name: "squad_engineering_ui", file: "./squad_engineering_ui.test.mjs" },
  { name: "soldier_model", file: "./soldier_model.test.mjs" },
  { name: "doctrine_roe_wra", file: "./doctrine_roe_wra.test.mjs" },
  { name: "mission_planner", file: "./mission_planner.test.mjs" },
  { name: "vehicle_damage_ballistics", file: "./vehicle_damage_ballistics.test.mjs" },
  { name: "logistics_deep", file: "./logistics_deep.test.mjs" },
  { name: "quick_battle", file: "./quick_battle.test.mjs" },
  { name: "environment_weather", file: "./environment_weather.test.mjs" },
  { name: "concentrated_fire", file: "./concentrated_fire.test.mjs" },
  { name: "higher_hq_ovt", file: "./higher_hq_ovt.test.mjs" },
  { name: "battle_replay", file: "./battle_replay.test.mjs" },
  { name: "tactical_overlays", file: "./tactical_overlays.test.mjs" },
  { name: "quick_battle_ui", file: "./quick_battle_ui.test.mjs" },
  { name: "tactical_panels_ui", file: "./tactical_panels_ui.test.mjs" },
  { name: "terrain_providers", file: "./terrain_providers.test.mjs" },
  { name: "casevac_shuttle", file: "./casevac_shuttle.test.mjs" },
  { name: "ux_wave_ui", file: "./ux_wave_ui.test.mjs" },
  { name: "casevac_engine", file: "./casevac_engine.test.mjs" },
  { name: "mgrs_overlays_canvas", file: "./mgrs_overlays_canvas.test.mjs" },
  { name: "mgrs_menu_mdmp", file: "./mgrs_menu_mdmp.test.mjs" },
  { name: "mgrs_coa_istar_ui", file: "./mgrs_coa_istar_ui.test.mjs" },
  { name: "hypsometry_relief", file: "./hypsometry_relief.test.mjs" },
  { name: "order_chain", file: "./order_chain.test.mjs" },
  { name: "route_turn_dash", file: "./route_turn_dash.test.mjs" },
  { name: "order_chain_ui", file: "./order_chain_ui.test.mjs" },
  { name: "combat_loop_integrity", file: "./combat_loop_integrity.test.mjs" },
  { name: "combat_status", file: "./combat_status.test.mjs" },
  { name: "contact_halt_modes", file: "./contact_halt_modes.test.mjs" },
  { name: "combat_physics", file: "./combat_physics.test.mjs" },
  { name: "fire_mission_api", file: "./fire_mission_api.test.mjs" },
  { name: "combat_hud_ui", file: "./combat_hud_ui.test.mjs" },
  { name: "combat_status_ui", file: "./combat_status_ui.test.mjs" },
  { name: "combat_status_perf", file: "./combat_status_perf.test.mjs" },
  { name: "combat_status_wiring", file: "./combat_status_wiring.test.mjs" },
  { name: "combat_engine_stage2a", file: "./combat_engine_stage2a.test.mjs" },
  { name: "sandbox_setup", file: "./sandbox_setup.test.mjs" },
  { name: "sandbox_victory", file: "./sandbox_victory.test.mjs" },
  { name: "sandbox_poligon_ui", file: "./sandbox_poligon_ui.test.mjs" },
  { name: "sandbox_stage1", file: "./sandbox_stage1.test.mjs" },
  { name: "sandbox_personnel", file: "./sandbox_personnel.test.mjs" },
  { name: "sandbox_personnel_wiring", file: "./sandbox_personnel_wiring.test.mjs" },
  { name: "symbol_tone", file: "./symbol_tone.test.mjs" },
  { name: "orbat_editor", file: "./orbat_editor.test.mjs" },
  { name: "orbat_poligon_wiring", file: "./orbat_poligon_wiring.test.mjs" },
  { name: "engineering_wiring", file: "./engineering_wiring.test.mjs" },
  { name: "poligon_ui", file: "./poligon_ui.test.mjs" },
  { name: "poligon_engine", file: "./poligon_engine.test.mjs" },
  { name: "terrain_perf", file: "./terrain_perf.test.mjs" },
  { name: "fow_perf", file: "./fow_perf.test.mjs" },
  { name: "vehicle_direct_fire", file: "./vehicle_direct_fire.test.mjs" },
  { name: "vehicle_heading", file: "./vehicle_heading.test.mjs" },
  { name: "soldier_bursts", file: "./soldier_bursts.test.mjs" },
  { name: "sensor_fusion_perf", file: "./sensor_fusion_perf.test.mjs" },
  { name: "terrain_los_turn_cache", file: "./terrain_los_turn_cache.test.mjs" },
  { name: "poligon_state_retention", file: "./poligon_state_retention.test.mjs" },
  { name: "vehicle_fire_casualties", file: "./vehicle_fire_casualties.test.mjs" },
  { name: "vehicle_recovery", file: "./vehicle_recovery.test.mjs" },
  { name: "vehicle_recovery_engine", file: "./vehicle_recovery_engine.test.mjs" },
  { name: "sandbox_save_compact", file: "./sandbox_save_compact.test.mjs" },
  { name: "sandbox_deployment", file: "./sandbox_deployment.test.mjs" },
  { name: "deployment_ui", file: "./deployment_ui.test.mjs" },
  { name: "company_aggregation", file: "./company_aggregation.test.mjs" },
  { name: "contact_axis_ui", file: "./contact_axis_ui.test.mjs" },
  { name: "poligon_fow_ui", file: "./poligon_fow_ui.test.mjs" },
  { name: "sandbox_relief_request", file: "./sandbox_relief_request.test.mjs" },
  { name: "sandbox_contact_axis", file: "./sandbox_contact_axis.test.mjs" },
  { name: "sandbox_strongpoints", file: "./sandbox_strongpoints.test.mjs" },
  { name: "sandbox_attacker_objectives", file: "./sandbox_attacker_objectives.test.mjs" },
  { name: "sandbox_deployment_trapezoid", file: "./sandbox_deployment_trapezoid.test.mjs" },
  { name: "battle_terrain_ui", file: "./battle_terrain_ui.test.mjs" },
  { name: "battle_terrain_restore_ui", file: "./battle_terrain_restore_ui.test.mjs" },
  { name: "weather_ui", file: "./weather_ui.test.mjs" },
  { name: "terrain_areas_ui", file: "./terrain_areas_ui.test.mjs" },
  { name: "unit_split_ui", file: "./unit_split_ui.test.mjs" },
  { name: "radial_per_unit", file: "./radial_per_unit.test.mjs" },
  { name: "sandbox_auto_spread", file: "./sandbox_auto_spread.test.mjs" },
  { name: "sandbox_autosave_idb", file: "./sandbox_autosave_idb.test.mjs" },
  { name: "sandbox_deployment_norms", file: "./sandbox_deployment_norms.test.mjs" },
  { name: "sandbox_side_tasks", file: "./sandbox_side_tasks.test.mjs" },
  { name: "sandbox_objectives", file: "./sandbox_objectives.test.mjs" },
  { name: "ai_roads_relief", file: "./ai_roads_relief.test.mjs" },
  { name: "battle_terrain_engine", file: "./battle_terrain_engine.test.mjs" },
  { name: "battle_terrain_online", file: "./battle_terrain_online.test.mjs" },
  { name: "pathfinding_relief_perf", file: "./pathfinding_relief_perf.test.mjs" },
  { name: "battle_terrain_areas", file: "./battle_terrain_areas.test.mjs" },
  { name: "battle_weather_engine", file: "./battle_weather_engine.test.mjs" },
  { name: "terrain_areas_movement", file: "./terrain_areas_movement.test.mjs" },
  { name: "state_dedup", file: "./state_dedup.test.mjs" },
  { name: "unit_split_engine", file: "./unit_split_engine.test.mjs" },
  { name: "sandbox_logistics_network", file: "./sandbox_logistics_network.test.mjs" },
  { name: "fire_clearance_engine", file: "./fire_clearance_engine.test.mjs" },
  { name: "sandbox_support_placement", file: "./sandbox_support_placement.test.mjs" },
  { name: "poligon_posture_ai", file: "./poligon_posture_ai.test.mjs" },
  { name: "engineering_chain", file: "./engineering_chain.test.mjs" },
  { name: "poligon_ai", file: "./poligon_ai.test.mjs" },
  { name: "fire_ui_a", file: "./fire_ui_a.test.mjs" },
  { name: "fire_ui_b", file: "./fire_ui_b.test.mjs" },
  { name: "real_fire_recon_assets", file: "./real_fire_recon_assets.test.mjs" },
  { name: "poligon_feedback_ui", file: "./poligon_feedback_ui.test.mjs" },
  { name: "logistics_ui", file: "./logistics_ui.test.mjs" },
  { name: "nakaz140_logistics_signs", file: "./nakaz140_logistics_signs.test.mjs" },
  { name: "vehicle_casevac", file: "./vehicle_casevac.test.mjs" },
  { name: "vehicle_casevac_fallback", file: "./vehicle_casevac_fallback.test.mjs" },
  { name: "battle_terrain_roads_cap", file: "./battle_terrain_roads_cap.test.mjs" },
  { name: "medpost_marker_visibility", file: "./medpost_marker_visibility.test.mjs" },
  { name: "medmodel_universal", file: "./medmodel_universal.test.mjs" },
  { name: "medmodel_hemisphere", file: "./medmodel_hemisphere.test.mjs" },
  { name: "no_nontoe_casevac", file: "./no_nontoe_casevac.test.mjs" },
  { name: "evac_task_queue", file: "./evac_task_queue.test.mjs" },
  { name: "fastest_route", file: "./fastest_route.test.mjs" },
  { name: "water_obstacles", file: "./water_obstacles.test.mjs" },
  { name: "amphibious_swim", file: "./amphibious_swim.test.mjs" },
  { name: "utm_zone_universality", file: "./utm_zone_universality.test.mjs" },
  { name: "route_modes_orders", file: "./route_modes_orders.test.mjs" },
  { name: "sandbox_strongpoints_live", file: "./sandbox_strongpoints_live.test.mjs" },
  { name: "logistics_dashboard", file: "./logistics_dashboard.test.mjs" },
  { name: "logistics_task_queue", file: "./logistics_task_queue.test.mjs" },
  { name: "logistics_queue_exec", file: "./logistics_queue_exec.test.mjs" },
  { name: "sandbox_universal_area", file: "./sandbox_universal_area.test.mjs" },
  { name: "sandbox_local_terrain", file: "./sandbox_local_terrain.test.mjs" },
  { name: "universal_engine", file: "./universal_engine.test.mjs" },
  { name: "universal_terrain", file: "./universal_terrain.test.mjs" },
  { name: "flat_relief_fallback", file: "./flat_relief_fallback.test.mjs" },
  { name: "universal_frago_modules", file: "./universal_frago_modules.test.mjs" },
  { name: "personnel_universal", file: "./personnel_universal.test.mjs" },
  { name: "mapsigns_universal", file: "./mapsigns_universal.test.mjs" },
  { name: "squad_engineering_universal", file: "./squad_engineering_universal.test.mjs" },
  { name: "squad_engineering_crossings", file: "./squad_engineering_crossings.test.mjs" },
  { name: "universal_hemisphere_soil", file: "./universal_hemisphere_soil.test.mjs" },
  { name: "southern_frame_routing", file: "./southern_frame_routing.test.mjs" },
  { name: "crossing_hp_impassable", file: "./crossing_hp_impassable.test.mjs" },
  { name: "crossing_knowledge_planner", file: "./crossing_knowledge_planner.test.mjs" },
  { name: "crossing_panel_ui", file: "./crossing_panel_ui.test.mjs" },
  { name: "crossing_signs", file: "./crossing_signs.test.mjs" },
  { name: "crossings_engine", file: "./crossings_engine.test.mjs" },
  { name: "hq_grant_per_category", file: "./hq_grant_per_category.test.mjs" },
  { name: "logistics_queue_api", file: "./logistics_queue_api.test.mjs" },
  { name: "map_crossings_engine", file: "./map_crossings_engine.test.mjs" },
  { name: "orbat_engineer_crossing", file: "./orbat_engineer_crossing.test.mjs" },
  { name: "pathfinding_polyline", file: "./pathfinding_polyline.test.mjs" },
  { name: "r18_logistics_requests_wiring", file: "./r18_logistics_requests_wiring.test.mjs" },
  { name: "hud_next_ui", file: "./hud_next_ui.test.mjs" },
  { name: "route_data_boot_ui", file: "./route_data_boot_ui.test.mjs" },
  { name: "route_picker_rivers", file: "./route_picker_rivers.test.mjs" },
  { name: "route_picker_ui", file: "./route_picker_ui.test.mjs" },
  { name: "sandbox_brigade_engineers", file: "./sandbox_brigade_engineers.test.mjs" },
  { name: "sandbox_hemisphere_resolution", file: "./sandbox_hemisphere_resolution.test.mjs" },
  { name: "squad_engineering_crossings_api", file: "./squad_engineering_crossings_api.test.mjs" },
  { name: "squad_engineering_crossings_known", file: "./squad_engineering_crossings_known.test.mjs" },
  { name: "squad_engineering_crossings_roles", file: "./squad_engineering_crossings_roles.test.mjs" },
  { name: "squad_engineering_crossings_stock", file: "./squad_engineering_crossings_stock.test.mjs" },
  { name: "supply_derived_ui", file: "./supply_derived_ui.test.mjs" },
  { name: "universal_hemisphere_frago", file: "./universal_hemisphere_frago.test.mjs" },
  { name: "universal_r18", file: "./universal_r18.test.mjs" },
  { name: "universal_ui_cleanup", file: "./universal_ui_cleanup.test.mjs" },
  { name: "logistics_queue_preconditions", file: "./logistics_queue_preconditions.test.mjs" },
  { name: "logistics_route_hold", file: "./logistics_route_hold.test.mjs" },
  { name: "terrain_10m_raster", file: "./terrain_10m_raster.test.mjs" },
];

if (process.env.FRAGO_E2E === "1") {
  specialists.push({ name: "real_hud_shell_ui", file: "./real_hud_shell_ui.mjs" });
}

function parseCounts(text) {
  const summary = [...text.matchAll(/(\d+)\/(\d+)\s+(?:passed|пройдено|PASS),\s+(\d+)\s+(?:failed|провалено|FAIL)/gi)];
  if (summary.length) {
    const m = summary[summary.length - 1];
    return { passed: Number(m[1]), total: Number(m[2]), failed: Number(m[3]) };
  }
  // node:test: сводка «ℹ pass N» / «ℹ fail N» (spec) или «# pass N» / «# fail N» (TAP).
  const nodePass = [...text.matchAll(/^\s*(?:ℹ|#)\s*pass\s+(\d+)\s*$/gm)];
  const nodeFail = [...text.matchAll(/^\s*(?:ℹ|#)\s*fail\s+(\d+)\s*$/gm)];
  if (nodePass.length && nodeFail.length) {
    const passedN = Number(nodePass[nodePass.length - 1][1]);
    const failedN = Number(nodeFail[nodeFail.length - 1][1]);
    return { passed: passedN, total: passedN + failedN, failed: failedN };
  }
  const passLines = (text.match(/^\s*PASS\b/gm) || []).length;
  const failLines = (text.match(/^\s*FAIL\b/gm) || []).length;
  return { passed: passLines, total: passLines + failLines, failed: failLines };
}

const suiteRows = [{ name: "core", passed, failed, total, ok: failed === 0 }];

for (const spec of specialists) {
  const file = path.join(here, spec.file);
  const child = spawnSync(process.execPath, [file], {
    cwd: path.resolve(here, ".."),
    encoding: "utf8",
    env: process.env,
  });
  const out = `${child.stdout || ""}${child.stderr || ""}`;
  console.log(`\n[${spec.name}] ./tests/${path.basename(spec.file)}`);
  process.stdout.write(out.endsWith("\n") || out.length === 0 ? out : out + "\n");
  const counts = parseCounts(out);
  const exitCode = child.status;
  const crashed = child.error || exitCode === null;
  const ok = !crashed && exitCode === 0 && counts.failed === 0 && counts.total > 0;
  if (crashed) console.log(`  ERROR  ${spec.name}: ${child.error ? child.error.message : "процесс завершился без кода"}`);
  else if (exitCode !== 0 && counts.failed === 0) console.log(`  ERROR  ${spec.name}: код выхода ${exitCode}`);
  console.log(`[${spec.name}] Итого: ${counts.passed}/${counts.total} пройдено, ${counts.failed} провалено${ok ? "" : "  FAIL"}`);
  suiteRows.push({ name: spec.name, ...counts, ok });
}

console.log("\n=== Сводка по наборам ===");
let allPassed = 0;
let allFailed = 0;
let allTotal = 0;
let anyFail = false;
for (const row of suiteRows) {
  allPassed += row.passed;
  allFailed += row.failed;
  allTotal += row.total;
  if (!row.ok) anyFail = true;
  console.log(`  ${row.ok ? "PASS" : "FAIL"}  ${row.name}: ${row.passed}/${row.total} пройдено, ${row.failed} провалено`);
}
console.log(`\nИтого: ${allPassed}/${allTotal} пройдено, ${allFailed} провалено`);
process.exit(anyFail || allFailed ? 1 : 0);
