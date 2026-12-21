# Review the current scene evidence

Read before `scene_plan_review` or `scene_review` when checking image targets,
node fidelity or spatial relations. Use the selected interpretation and stored
plan; the conflict policy is owned by scene interpretation.

## Evidence for the iteration

Poll `scene_get` with `images: "none"` until the edit completes, then read its
new `images: "render"` once. Compare it with the original reference for that
camera at a comparable crop and aspect ratio. Inspect each paired camera render
using `images: "camera"` and its stored `referenceName`; reuse observations while
the images remain in active context. Reload needed evidence after compaction.

Check edited features, relevant auxiliary relationships and every frozen
current-stage criterion. Use the object summary and `objectName` inspection to
diagnose differences. Do not claim to have inspected unavailable images.
Low-resolution evidence cannot establish a small detail's fidelity; inspect a
high-resolution local view when its visible pixels are insufficient.

## Local geometry and global composition

During `layout`, verify only the coarse 3D spatial framework from `images: "render"`
(optionally aided by `images: "alignment"`) and `layoutAnchors`/`nodeBounds`:
all major subjects present at plausible world meters, rough front-to-back depth
order, ground support and unobstructed paired camera framing. Never fail `layout`
for coarse proxy shapes, unimported Provider GLBs, or tight silhouette contour
gaps—those belong to `geometry` and `composition`. Passing `layout` auto-advances
to `geometry` and freezes `scene.layoutAnchors`.

In world mode, compare the gray scene with the planned layout from above and
from representative ground-level positions. Use the structural preview or
diagnostic cameras when the default view leaves a relationship unclear. Check
connections, relative scale and key sightlines against the planned criteria.
After holon assembly, repeat the route and boundary checks in the parent scene.
A missing critical connection fails its layout criterion even at a high visual
score. Base the visual score on the planned scene.

During geometry with an inventory, inspect every page of `images: "local_crops"`
(using `cropOffset` when more than 8 prominent nodes exist) and
`inspection.summary.referenceMeasurements`. When isolated thumbnails are present,
each 3-column geometry panel compares **Col 1** (reference crop + cyan segmentation
mask), **Col 2** (unoccluded isolated 3D single-prototype / tight-cluster close-up;
wide merged scatter meshes automatically zoom into a local cluster, and empty/sub-pixel
thumbnails display a red `BLANK` border), and **Col 3** (segmentation mask alignment:
cyan = reference mask missing in render, magenta = rendered mask outside reference,
green = overlap, with `mask[IoU, cov]` and red `MISS 0%` when absent). Do not fail
`geometry` for minor global camera/pose offset in Col 3 (leave that to `composition`),
but **never mark a node `passed: true`** if its thumbnail is blank (`[BLANK_THUMB]` /
`thumbCov < 1%`), if it is a degenerate merged scatter field (`mergedScatterField`
with `avgFaces <= 2.5`), or if its measured segmentation mask is completely missing
(`MISSING_IN_MASK` / `cov = 0%`). Never carry over a prior pass when details are
unobservable—fail it and require real multi-petal/multi-blade `Collection Instance`
prototypes (`>= 12` faces per prototype cluster). When isolated thumbnails are absent
(or during `composition`), the 4/5-column panel compares reference crop, render crop,
same-coordinate contour diff (placement/scale drift), and tight-aligned contour diff
(pure geometry shape decoupled from pose), plus `poseEdgeF1`, `shapeEdgeF1`, `diagnosis`,
and 2D->3D `alignmentDelta` hints. Update the per-asset/part `nodeChecklist`;
inventory-backed geometry acceptance requires full local-crop inspection.
Correct large forms before adding surface detail.

After each geometry edit, recheck the paired views and structural review views
for regressions, including unchanged subjects affected by support, terrain,
vegetation or occlusion. Improving or promoting a checkpoint does not approve
geometry. Use the same affected measurements to compare the working version
with its baseline; expand the comparison when dependencies expand.

During composition, discrete `object`, `prototype` and
`procedural_architecture` meshes are frozen. Continuous terrain relief,
scatter distribution, child assembly and object/camera placement remain
tunable. Inspect the five gray review views and use both `images: "alignment"`
(Image 1: 45% reference blended under 55% render with numbered badges, real
rendered contours, and drift arrows; Image 2: dual-color cyan/magenta
structural contour diff + Edge F1/Chamfer metrics and 2D->3D shift/scale hints)
and `images: "depth_diff"` (1:1 monocular reference depth, affine-aligned
Blender Z-depth, and signed depth residual heatmap with stratified near/mid/far
hotspots D1-D3, `perspectiveDiagnosis` for telephoto/high-camera compression,
pairwise `orderingViolations`, and segmented skyline zone diagnostics) for every required
reference view.
Check silhouettes, anchors, global layout, 3D depth ordering, skyline profile
and occlusion. Recheck previously passing views after editing. When `perspectiveDiagnosis`
flags `compressed_telephoto_or_high_camera` (near layer too far while mid/far landmarks read too close)
or `orderingViolations` flags inverted front-to-back order, do not merely push distant landmarks back:
use `scene_optimize` with `optimizeCameras: true` (coupled dolly-zoom, height-pitch, and orbit-yaw solver,
optionally with `movableNodeIds`) to jointly match 2D silhouettes and 3D depth ratios before fine-tuning terrain/scatter.
For required reference views, apply the stage's image and depth measurements: required
reference checks that fail or lack measurements, or `compositionDepthMetrics`
with `severity: "severe_mismatch"` (including severe perspective compression, major node drift, or
front-to-back ordering inversions), automatically block composition acceptance
regardless of visual score so the workflow returns to `edit` to repair camera
distance/lens, terrain relief/slope, or object depth placement within budget.
If `depth_diff` or `alignment` reveals that a frozen discrete mesh itself has
wrong 3D proportions, record a `macro_geometry` or `plan_asset` gap in
`perceptualGaps` so `workflowState.recommendedBackprop` can route a scoped
upstream revision. Composition reaches user confirmation when its criteria,
required checks and depth checks pass. Follow the returned decision when gaps
remain.

## Submit a review

Bind `scene_review` to the runtime `inspection.id` as `inspectionId` and the
exact current iteration. Include:

- Every current-stage criterion exactly once; final covers all criteria.
- Observed evidence, visual score, regressions, whether gaps are repairable and
  one bounded next action. Provide at most three ranked `repairs`.
- One `referenceEvidence` observation per stored reference. Give an explicit
  `matches` verdict for reconstruction or a required world view. Explain
  resolved exclusions and fail required comparisons with significant differences
  or unavailable evidence. In world mode, fail missing required spatial features
  in the corresponding layout criteria.
- For staged work, one `observations` entry per criterion with graph node ID,
  target, actual observation, visual evidence and runtime `sceneEvidence` or an
  explicit limitation. Cite a stored `referenceView` when the criterion uses it.
- For failed items, reason, concrete correction and a rerender acceptance check.

When `referenceInventory` exists, cover every active node in
`scene_get.expectedChecklistNodeIds` with `nodeChecklist`. Verify real mesh
presence in `nodeBounds` and fidelity against selected `visualTraits`.
Use `targetBox` and `referenceMeasurements` for required frame matches.
Object presence or a broad passing box does not establish likeness.
Missing geometry, failed measurements or violated traits require
`passed: false` and a correction; a high global score cannot override them.

In `lighting_base`, `appearance` and final, judge each lighting criterion by its
visible result in the planned camera. Missing beams, glow or illumination fail
even when the corresponding light exists. Read
[appearance workflow](appearance-workflow.md) and review
`scene_get.expectedCriterionIds`, including persistent global criteria.
Inspect `images=material_diagnostic`, `images=render`, and `images=global_diff`
(1:1 side-by-side reference, render, and multi-channel residual heatmap) for
each edited iteration before appearance review, alongside `summary.appearanceHealth`
(`dotCameraForward`, `cycles.diffuseBounces`, stacked/emissive/flat-roughness/no-normal
warnings) and `appearanceColorMetrics` (`contrastRatio`, `lumaStdRatio`, `dP5`).
When the reference exhibits clear directional light-vs-shadow modeling or grazing
lateral shadows while the render is backlit (`dotCameraForward > 0`) or tonally flat
(`lumaStdRatio < 0.75` / `contrastRatio < 0.70`), fail the review and route a
`lighting_tone` gap specifying the required key-light azimuth/grazing angle and
key-to-fill contrast. Report open-ended
`perceptualGaps` attributing major visual gaps to `rootLayer`
(`plan_asset`, `macro_geometry`, `macro_composition`, `elastic_detail_medium`,
`surface_material`, or `lighting_tone`) with `affectedNodeIds` and
`affectsCamera` when applicable. Follow `workflowState.recommendedBackprop`
to route upstream gaps via `scene_plan_patch` or cross-stage `scene_revise`
within `backpropBudget` instead of compensating with wrong downstream levers. Check semantic regions under neutral light, then material
response under scene lighting. Check global coverage and contrast before local
details; a failed global check cannot be traded for fewer local failures.

For reference anchors, measure `referenceAlignment` boxes from the actual
same-crop render, never from scene coordinates. Composition and final must
cover all anchors. The service computes the largest edge displacement and
does not complete the request above 8% of the frame.

For every relation bound to a current-stage criterion, submit one
`relationReviews` entry using runtime `relationChecks` and visual evidence;
final covers all relations. Failed or unmeasurable numeric checks cannot pass.
A numeric pass still needs visual verification. Failed relations require a
correction and failed linked criteria. Recheck dependencies after moving a
participant; `affectedRelations` identifies checks, not extra edit permission.

Keep original excluded reference differences visible in the report. Do not
claim the service has automatically waived them: incompatible frozen masks or
required evidence remain a planning limitation until corrected through the
owning workflow.
