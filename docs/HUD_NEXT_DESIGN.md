# FragO HUD Next

Status: prototype implementation on branch `Newhud`. Not production-verified.

## Product direction

**Professional power. Intuitive control.** FragO is a dense operational command environment, not a conventional strategy-game HUD. Simplify access to capabilities, never the simulation mechanics.

## Architecture

- HUD Next is a presentation layer mounted by `ui/mgrs_app.js`.
- It receives the existing application API and reads the same live `state` object.
- Unit selection is delegated to `app.selectUnit`; refreshes use `app.renderAll`.
- The legacy HUD and simulation engine remain in place. The legacy interface can be restored with the HUD Next header control.
- No duplicate simulation state, order resolver, combat logic, or fog-of-war model is introduced.

## Interaction model

- Map remains the primary operational workspace.
- OPS: shared operational overview and selected-element context.
- FORCE: player-controllable order of battle; selecting a row delegates to the existing unit-selection API.
- INTEL: displays only data returned by the existing side-specific intelligence view. It must not infer or promote unconfirmed contacts.
- LOG: recent events when exposed by the live state.
- HQ and LAYERS controls delegate to existing application drawer controls.

## Visual system

- Graphite/navy surfaces, restrained cyan functional accent, fine structural dividers.
- Compact engineering typography and tabular status values.
- No decorative tactical effects, oversized game buttons, or ornamental cards.
- Mobile portrait-first, with a wider persistent command rail on desktop.

## Current prototype scope

- New files: `ui/hud_next.js`, `ui/hud_next.css`.
- Existing entry points: `index.html`, `ui/mgrs_app.js`.
- The prototype currently provides a compact command shell, section navigation, friendly-force list, intelligence/log summaries, and legacy-HUD return control.

## Required follow-up validation

1. Open the `Newhud` branch build and verify the HUD Next shell mounts after the game initializes.
2. Verify selection from FORCE synchronizes the map and existing unit sheet.
3. Verify HQ and LAYERS drawer actions against the current `setDrawer` contract.
4. Confirm the intelligence view is side-scoped and contains no actual-state leakage.
5. Check iPhone portrait, landscape, tablet, and desktop layouts.
6. Run the repository's essential batched test suite and browser smoke test.
7. Do not call this production-ready until those checks pass.

## Acceptance guardrails

- Existing mechanics and legacy HUD remain functional.
- HUD Next reads the same state and uses existing command handlers.
- Known and Actual fog-of-war remain separated.
- No external runtime dependency is added.
