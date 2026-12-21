# Freeze and verify a scene plan

Read before submitting or verifying `scene_plan`. Use the selected interpretation
and existing user decisions as the target. Keep the scene's stored reference
roles, upload numbering and paired camera names.

## Graph and construction routes

Give every graph node a stable ID, parent, kind, label, description and direct
Blender object names. Every plan requires `graph` and `assets`; full reconstruction
also requires ordered `workflow` stages ending in final. Set independent
`relations` for new multi-object plans, or `[]` when no inter-object constraint
is needed. `parentId` owns hierarchy, not independent constraints.

Route every non-group node through the asset workflow:

| Topology | Route |
| --- | --- |
| Non-parametric organic or sculpted standalone hero item (clean crop) | `object`, through a discovered 3D Provider |
| Multi-part building or architectural shell | `procedural_architecture`, Blender multi-mesh and modifiers |
| Parameterized props, occluded/small background vegetation & rocks, or preflight-failed fallback (must pass Col 5 isolated prototype inspection) | `procedural_asset`, Blender procedural + Collection Instances (no Provider) |
| Repeated visually prominent organic/sculpted prop or foreground/midground hero natural prototype (trees, weathered boulders with clean crop) | `prototype`, Provider plus Collection Instances |
| Dense low ground cover (`<= 1.25 m` grass/wildflowers/pebbles) | `procedural_scatter`, procedural clusters or Geometry Nodes |
| Continuous terrain, environment field or attached trim | `structure`; inspected existing geometry uses `existing` |

Do not merge distinct subjects into one omnibus node or prototype. Large
buildings occupying at least 8% of the image need distinctive child `part`
nodes. When listing elements in `referenceInventory`, prefer tight
`targetPolygon` silhouettes (3–32 points) for irregular objects (terrain,
mountain flanks, foreground boulders, trees, shrubs, flower patches, buildings),
and split spatially separated clusters (such as left and right distant mountain
wings occluded by a central castle, or separate foreground shrubs) into multiple
inventory elements mapping to the same `nodeId` rather than drawing one wide
rectangle across unrelated subjects. Use the asset reference for Provider
discovery, reference crops, approval and import requirements; use Blender code
guidance for execution thresholds. The service bundles no Provider or credentials.

## Observable targets and stages

Freeze the target, 1–12 observable criteria with unique IDs and severities,
bounded implementation steps and a visual threshold from 0 to 100.
For reconstruction, order `layout` → `geometry` → `composition` → `materials_base` →
`lighting_base` → `appearance` → final (plans starting directly at `geometry`
remain supported for backward compatibility); composition user confirmation cannot
be disabled. Read [appearance workflow](appearance-workflow.md) for basic
materials, basic lighting and joint refinement. Example finite budgets are
2, 5, 3, 2, 2, 3 and 2 rounds respectively, applied to the whole scene.
New appearance plans include all three appearance stages and at least one
observable `scope: "global"` criterion; final covers every criterion.

Layout criteria verify coarse 3D spatial massing, physical scale, support height,
front-to-back depth order and rough camera framing (relaxed proxy gate; no
`local_crops` or fine silhouette IoU blocking). Geometry and composition criteria
test shape, dimensions, placement, occlusion and camera in gray evidence. Material/color
and lighting criteria use appearance renders. Give defining features their own criteria and include them in
composition when framing can change their visibility. Describe a requested
lighting effect by its visible result and the camera showing it. Add earlier
structural criteria only for geometry it depends on, such as an opening or lamp
face; tune illumination in `lighting_base` and refine material/light response
together in `appearance`. Identify semantic part regions independently of
lighting; inspect neutral material diagnostics and intended scene lighting.

Carry each defining relationship from the interpretation into an observable
criterion. Record non-rigid and scene-wide visual phenomena in
`visualObservations` across the four domain-agnostic dimensions
(`surface_character`, `medium_space`, `lighting_optics`, `micro_dressing`) with
a normalized `regionBox` and `ownerStage`; use `sceneRole: "volume_effect"` or
`"detail_dressing"` for elastic atmosphere/detail layers that may require
bounded refinement without disturbing frozen macro architecture or subjects.
When `learning.recalledChecklists` returns active `visual_checklist` items from
long-term memory for the scene, audit each item in `plan.recalledMemoryAudit`
as `applied` or `not_applicable` with a concise reason grounded in the current
references. Bind scale, depth and occlusion relationships to geometry or
composition using independent relations and reference checks where applicable.
Bind defining material distinctions to `materials_base`. For defining visual
effects, use [appearance targets](appearance-workflow.md) and bind the criterion
to the first lighting review and subsequent appearance reviews. Use a global
criterion when an effect defines the overall frame.

The `layout` stage (first 1–2 edits) executes the **Camera-First Proxy Blockout**:
lock each paired camera's rough lens, elevation, pitch and horizon against the
reference alongside coarse 3D massing proxies and rough ground for every major
subject, before generating Provider GLBs or investing in fine local detail.
Keep camera 1 active and preserve camera names. Passing `layout` freezes
`scene.layoutAnchors` (world dimensions, `minZ`, camera distance and facing yaw)
and automatically advances to `geometry`, where scripts read
`scene_utils.get_layout_anchor(node_id)` to build/import high-fidelity assets at
the anchored world scale without deleting the layout framework.

## World layout

Use `referenceMode: "reconstruction"` when the user asks to recreate or
reproduce supplied reference image(s) (e.g. “生成如图所示的场景”, “还原参考图”,
“rebuild this scene”). Use `referenceMode: "world"` for new or explicitly
modified 3D world layouts where references guide style or layout and mandatory
camera matching is scoped to explicitly requested views. Direct reference
recreation prompts cannot omit paired views under `referenceMode: "world"`.

In world mode, bind a short list of observable spatial requirements to
`layoutCriterionIds`. Use the Scene Graph and independent relations for
connections, relative size, support, occlusion or landmarks that are relevant
to the scene. Describe the input evidence and any consequential inference.
Specify an overhead or orbit view and representative ground-level positions
that expose spatial errors. For an open world, plan a route through connected
zones and use its viewpoints to check sightlines. Check traversability against
the requested movement abilities when the scene is intended to be playable.

Check these criteria during geometry and composition. A holon parent checks
the shared layout in geometry and the assembled world in composition. Use
`referenceChecks` for optional image diagnostics. When the user explicitly
requests a camera match, list only the selected views in
`requiredReferenceViews` and add a check for each one. Use a selective
`referenceInventory` when asset sourcing needs reference crops.

## Image reconstruction

For the primary image, freeze 2–8 major `referenceAnchors` as normalized
`[left, top, right, bottom]` boxes, including the main subject and defining
foreground/background regions. Measure from the original image. Camera
distance and subject size are separate targets. Change a target only for an
explicit user-requested departure and record its scope.

For multi-view reconstruction, use `strict_euclidean` when the views are exact
captures of one rigid space, or `primary_anchored` for compatible concept views
with perspective drift. The latter scales auxiliary tolerances by 1.5; it does
not resolve structural conflicts.

For multi-subject reconstruction with at least five non-group nodes, scan
foreground, midground and background independently per view and freeze
`referenceInventory`: `targetBox`, selected `visualTraits`, `distinctIdentity`
and `nodeId`. Unique characters, signs, storefronts and landmarks require
distinct identities. Ground secondary terrain `structure` features (such as
paths, roads or rock outcrops) in `referenceInventory`; never copy unreferenced
objects from historical `scene_library_search` cases. Record exact counts or
text only when observed or explicitly decided; do not convert a hidden total or
uncertain reading into a fact.

Bind `referenceChecks` before freezing the plan. Use silhouette/box masks for
each paired view and every prominent foreground/midground inventory element
occupying at least 2% of the frame. Separate prominent prototype instances with
distinct `objectName` targets. Prominent architecture and primary terrain
occupying at least 35% need silhouette contours, not only boxes. Optional
point/edge checks supplement masks. Landmarks must remain parented to their
actual geometry; never slide an Empty to simulate alignment.

Include auxiliary-view spatial criteria for compatible shared objects and
planes. Keep original observations and excluded conflicts distinguishable in
the interpretation handoff; selected traits and measurements must describe one
constructible target. Plan final GLB loading and viewer verification separately
from `scene_review`.

## Independent plan verification

After every successful `scene_plan`, including corrected resubmissions with the
same node IDs, inspect `scene_get images=plan_overlay` (and use
`images=reference_grid` when drafting or fixing coordinates) to verify every
`referenceInventory` box, `referenceChecks` silhouette polygon, `appearanceTargets`
box and unannotated high-contrast hotspot directly on the reference image before
calling `scene_plan_review`. Inspect the latest stored plan in a separate
read-only pass. Use an authorized read-only subagent when available; otherwise
perform the pass sequentially.

Check `coverage`, `hierarchy`, `spatial` and `stage_checklists`, each with concrete
evidence. Re-scan every original reference independently of the old inventory
for omitted or merged subjects, parts, counts, text and spatial relationships.
In world mode, check coverage against the selected scene requirements, then
verify zone relationships and camera evidence independently.
Check participant roles, world axes, tolerances, criterion bindings, wall
planes, depth and occlusion. Verify that resolved conflicts were transferred to
the stored target, not reintroduced as contradictory requirements.
In `stage_checklists`, cite each defining relationship ID, its reference, the
stored criterion and the first stage that reviews it. Fail this check when a
defining relationship lacks an observable pass condition or a review in the
stage responsible for it.

List actual omissions in `unmappedVisualElements` and mark `coverage` false.
Explain deliberately excluded conflicting features in `referenceEvidence`;
do not disguise an omission as a resolved conflict. Include one observation per
stored reference asset. Missing or unavailable comparison and unresolved
structural contradiction cannot pass. Failed checks return to planning; every
updated plan needs fresh verification. Resolve all required assets only after
this pass succeeds and before the first assembly edit.
