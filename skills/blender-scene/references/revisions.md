# Explicit finite scoped revisions and cross-stage backpropagation

Read when authorizing a scoped structural repair, a cross-stage backpropagation
hop from `materials_base`/`lighting_base`/`appearance`/`final`, or an
incremental `scene_plan_patch`. Ordinary continuation of a paused phase uses
`scene_review_decision`.

Read `scene_get images=none` first. Check `workflowState.recommendedBackprop`
and `workflowState.backpropBudget` (default `maxBackpropHops = 3`). Bind exact
phase, status, iteration and `updatedAt` with a unique `requestId` in
`scene_revise` (or `scene_plan_patch` for `plan_asset` gaps). Supply feedback,
`sourceGapIds`, authorized `scopeNodeIds` and 1–8 additional rounds.

- **Composition-first camera, scale & depth gate (do NOT prematurely backprop to `geometry`)**:
  while in `composition`, if `composition` has remaining budget and either `spent === 0` or unresolved `macro_composition` blockers / `severe_mismatch` depth drift (`too_close`/`too_far`, `causalRouting.preferOptimizeCamerasFirst`) exist, **calibrate camera pose/lens, global object uniform scale, and depth spacing inside `composition` FIRST** via `scene_optimize(optimizeCameras=true, allowScale=true, allowRaySlideScale=true)` and `composition` `scene_edit` (which permits world location/rotation/scale on all objects plus terrain/scatter mesh edits). Never jump straight back into a camera-locked `geometry` revision before composition has corrected oversized subjects or wrong viewing distance—re-evaluate after camera & scale lock so geometry backprop only repairs genuine local mesh defects.
- **Cross-stage structural backprop (`geometry` / `composition`)**: permitted
  from `materials_base`, `lighting_base`, `appearance`, or `final` within
  `backpropBudget`. Always re-ground directly on the original reference images
  first (`scene_get images=references`, `images=alignment`, `images=depth_diff`,
  and `images=local_crops` for scoped nodes) rather than patching old scripts
  from evaluator text alone; treat evaluator findings as attention pointers and
  rebuild scoped geometry/terrain from reference evidence (using
  `scene_utils.build_depth_lifted_terrain`, `scene_utils.get_ref_anchor_volume`,
  `scene_utils.sample_scatter_from_ref_regions`, and `scene_optimize(optimizeCameras=true)`)
  whenever macro topology or perspective diverges. Only scoped geometry and local placement may change
  (or cameras when `targetPhase` is `"geometry"` or `"composition"` and `allowCameraEdit: true`,
  still enforcing `lens ∈ [14, 120]mm` and `|shift| <= 0.08`). Unrelated
  objects, materials and lights stay frozen. The service remembers `returnPhase`,
  runs a zero-edit composition revalidation on close, checks cross-hop
  regression against `baselineMetrics` (rolling back if global metrics degrade),
  and returns directly to `returnPhase` (or `materials_base` if new unshaded
  meshes were created).
- **Appearance-layer backprop (`materials_base` / `lighting_base` / `appearance`)**:
  from `final`, reopens that appearance phase with geometry and placement still
  frozen and re-enables `scene_appearance_search` (and elastic detail mode when
  `elastic_detail_medium` gaps are targeted), then returns directly to `final`.
- **Incremental plan patch (`scene_plan_patch`)**: for `plan_asset` gaps
  (omitted subjects, coarse decomposition, bad GLB needing replacement, or
  mis-estimated `referenceChecks`), patches the active plan in-place without
  clearing unrelated built assets, materials or lights. Inspect
  `images=plan_overlay` and run `scene_plan_review` to activate the scoped
  geometry repair (failed patch reviews atomically revert to the pre-patch
  snapshot).

The service archives prior checkpoints/state and tracks successful revision
edits separately. Original budgets, spending and reviews remain. Failed
transactions reuse their candidate without spending a successful round.
Target `sourceGapIds` must converge (no remaining blocker/major verdict on
those IDs) before a revision closes as passing.
