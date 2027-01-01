# FragO HUD Next

Status: active parallel implementation on branch `Newhud`. The current interface shell is implemented; visual, interaction and device validation remain in progress. Not production-verified.

## Product standard

**Professional power. Intuitive control.**

FragO is a professional operational command environment, not a conventional strategy-game HUD. Simplify access to capabilities, never the simulation mechanics.

## Architecture and invariants

- HUD Next is a presentation layer mounted by `ui/mgrs_app.js`.
- It reads the existing live `state` object and delegates selection, commands, map actions and drawers to the existing application API.
- The legacy HUD and simulation engine remain intact. The header provides a return path to the legacy HUD.
- No duplicate simulation state, order resolver, combat logic, intelligence model or fog-of-war model is introduced.
- The MGRS map remains the central operational workspace.
- Intelligence is rendered only from the current side-scoped `getIntelView()`; actual enemy state must never be used as a substitute.

## Workspace areas

- OPS — common operational picture and selected-element context.
- FORCE — player-controllable order of battle and search.
- INTEL — known contacts from the side-specific intelligence projection.
- COMMAND — contextual access to existing command workflows.
- COMMS — available network and EW status.
- LOGISTICS — existing sustainment and CASEVAC workflows.
- ANALYTICS — turn summary, event activity and AAR.
- SYSTEM — presentation-level settings and legacy HUD return.

## Interaction model

- Selecting an element in FORCE delegates to `app.selectUnit` and `app.renderAll`, keeping map and legacy selection state synchronized.
- HUD Next renders detailed selected-element summaries only for units accepted by `app.isPlayerControllable`; selecting a non-controllable unit does not expose its actual state in these panels.
- Contextual maneuver/route actions route through the existing radial menu; fire targeting and CASEVAC enter native map-pick flows. Captured-radio gameplay is resolved by the simulation when a friendly unit occupies a neutralized enemy position; the HUD displays the resulting station and its side-scoped SIGINT through existing unit and Intel views. The command dock opens the existing pre-turn summary for the next-turn action and respects the native terrain-loading gate. On mobile, the workspace dismisses before map-bound actions so it does not obstruct the interaction.
- COMMAND has two views: Приказы lists all current and queued orders for the selected unit; Матрица синхронизации shows every controllable unit by P0 (current phase), P+1 and later queued turn offsets, with event-driven orders in a conditional row. Current routes and queued movement/indirect-fire points show their MGRS destination; direct-fire target coordinates appear only when the target is identified in the side-scoped INTEL projection. Огонь and Манёвр open their existing radial groups; Действия opens the existing unit-card orders page. In matrix view, those three controls toggle category filters, and clearing all filters restores the full matrix.
- When terrain loading blocks the next-turn action, its disabled state and accessible name both explain that the terrain is still loading.
- HQ, layers, AAR, journal, unit-sheet, logistics and CASEVAC actions reuse existing controls and APIs.
- On mobile, native map controls, unit-sheet transitions and overlay workflows dismiss the workspace before handing control to the existing interface; desktop keeps its persistent workspace.
- HUD Next hides only Legacy shell chrome. Native drawers, the unit sheet and AAR remain mounted and interactive above the new workspace.
- The mobile panel is a dismissible bottom workspace; the command dock remains compact and map controls are not permanently obscured.
- Portrait, landscape, tablet and desktop use the same browser HUD and application state, with responsive panel placement rather than a second command system. Portrait uses a bottom workspace; mobile landscape uses a left workspace rail and a right unit card. Selecting a unit does not open a hidden mobile panel; explicit close controls collapse both the HUD workspace and expanded unit card.
- Periodic HUD refreshes leave unchanged content mounted and preserve scroll and command-tab focus when data changes, so navigation does not jump between views during play.
- Desktop uses a persistent left workspace with a separate command dock.
- The workspace is progressively disclosed; panel visibility is independent from simulation state.
- Deferred cross-panel actions are tracked and cancelled on HUD teardown, preventing delayed UI work after unmount.
- On mobile, a collapsed workspace is visually hidden and removed from keyboard navigation; Escape closes it and restores focus to the panel toggle. Visible controls expose keyboard focus styling.
- Workspace status content is not a live region, so the 1.8-second refresh does not repeatedly announce the full panel to screen readers.
- Workspace visibility and accessibility state update immediately when the viewport crosses the mobile/desktop breakpoint; the media-query listener is removed on teardown.

## Visual system

- Graphite/navy surfaces, restrained cyan functional accent, fine structural dividers.
- Compact engineering typography and tabular status values.
- Strict geometry, minimal ornament, no game-like cards or decorative tactical effects.
- Responsive portrait-first mobile layout with landscape/tablet/desktop adaptation.
- Reduced-motion preference is respected.

## Current implementation

- `ui/hud_next.js`: operational workspace, eight navigation areas, selected-element summary, friendly force search across identity/status/orders/MGRS, selection-aware force cards with personnel and supply readings, side-scoped intelligence list, two-mode COMMAND view with order list and filterable P0/P+N phase matrix, next-turn entry through the native summary, system controls.
- COMMS reads `state.commsNetwork` and per-unit `comms` projections created by the existing communications engine; it derives the friendly link and jamming summary without recomputing network state.
- LOGISTICS reads the existing read-only dashboard projection through the application API; the panel summarizes nodes, active transport, unit shortfalls and CASEVAC requests without initializing or changing logistics state.
- ANALYTICS reads the existing AAR report and displays only the active player's casualty totals; the detailed report remains in the native AAR view.
- `ui/hud_next.css`: responsive desktop workspace, mobile bottom sheet, compact command dock, typography and visual tokens.
- `tests/hud_next_ui.test.mjs`: focused static integration-contract checks, included in `tests/run_all.mjs`.
- `index.html`: HUD Next stylesheet and application cache versions updated; `ui/mgrs_app.js` points to the refreshed HUD Next module.
- `src/turn_engine.js`: deterministically resolves one radio-capture attempt when a friendly unit occupies the position of a neutralized enemy. The existing capture and radio-intel APIs remain responsible for radio condition and network-limited SIGINT. The captured commander's echelon is persisted; an echelon-scoped captured-map data model is still needed before displaying map contents.

## Validation still required

1. Run the repository's essential batched test suite, including the HUD Next integration-contract checks.
2. Open the `Newhud` branch build and verify the HUD Next shell mounts after game initialization.
3. Verify FORCE selection synchronizes the map and existing unit sheet.
4. Verify command, route, fire, HQ, layers, logistics, CASEVAC, AAR and journal entry points against the live API, including native overlays while HUD Next is active.
5. Confirm the intelligence view is side-scoped and contains no actual-state leakage.
6. Check iPhone portrait, landscape, tablet and desktop layouts, including safe areas and map obstruction.
7. Confirm the legacy HUD can be restored and still works.
8. Do not call this production-ready until those checks pass.

## Acceptance guardrails

- Existing mechanics and legacy HUD remain functional.
- HUD Next reads the same state and uses existing command handlers.
- Known and Actual fog-of-war remain separated.
- No external runtime dependency is added.


## Responsive transition focus policy

When the viewport crosses from desktop to the mobile breakpoint, HUD Next closes the mobile workspace instead of carrying an open desktop panel into the map workspace. If keyboard focus was inside the workspace, focus moves to the panel toggle after the workspace becomes inert and hidden. Returning to desktop keeps the workspace available without forcing focus changes. The viewport listener is removed during HUD teardown.


## Periodic refresh focus continuity

The 1.8-second state refresh preserves keyboard focus for an action inside the workspace by matching its action key and occurrence after rerender. The unit search remains exempt from periodic rerendering while focused, preserving its query and caret. This keeps live status updates from interrupting keyboard operation.


## Search input and event delegation resilience

The FORCE search does not rerender its input during an active IME composition session. Once composition completes, the filtered list updates while restoring the caret and selection range. Delegated click handling normalizes non-Element event targets before resolving workspace actions.
