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

In world mode, compare the gray scene with the planned layout from above and
from representative ground-level positions. Use the structural preview or
diagnostic cameras when the default view leaves a relationship unclear. Check
connections, relative scale and key sightlines against the planned criteria.
After holon assembly, repeat the route and boundary checks in the parent scene.
A missing critical connection fails its layout criterion even at a high visual
score. Base the visual score on the planned scene.

During geometry with an inventory, inspect every page of `images: "local_crops"`
(using `cropOffset` when more than 8 prominent nodes exist) and
`inspection.summary.referenceMeasurements`. The local panels compare each
prominent reference crop, matching render crop and 45%/55% blend. Update the
per-asset/part `nodeChecklist`; inventory-backed geometry acceptance requires
full local-crop inspection. Correct large forms before adding surface detail.

After each geometry edit, recheck the paired views and structural review views
for regressions, including unchanged subjects affected by support, terrain,
vegetation or occlusion. Improving or promoting a checkpoint does not approve
geometry. Use the same affected measurements to compare the working version
with its baseline; expand the comparison when dependencies expand.

During composition, discrete `object`, `prototype` and
`procedural_architecture` meshes are frozen. Continuous terrain relief,
scatter distribution, child assembly and object/camera placement remain
tunable. Inspect the five gray review views and use `images: "alignment"` for
required frame matches or optional framing diagnostics.
Alignment panels blend 45% original reference and 55% appearance render; they
supplement gray structural evidence rather than replacing it.

Check silhouettes, anchors, global layout, depth and occlusion. Recheck
previously passing views after editing. For required reference views, apply
the stage's image measurements. Required checks that fail or lack measurements
block composition and final regardless of visual score. Composition reaches
user confirmation when its criteria and required checks pass. Follow the
returned decision when gaps remain.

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
each edited iteration before appearance review. Report open-ended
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
