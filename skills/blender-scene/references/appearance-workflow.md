# Establish and refine appearance

Read when planning appearance stages or editing after composition approval.
Use the stored stage names; do not swap or reset stages in an existing run.
Existing `materials`/`lighting` plans remain valid and allow material/light
feedback while preserving geometry and placement.

For new reconstruction plans, use:

| Stage | Work and acceptance |
| --- | --- |
| `materials_base` | Establish basic PBR, UVs and semantic material regions. Keep scene lights unchanged. |
| `lighting_base` | Establish global illumination, visible light distribution and contrast with those materials. Adjust emissive surfaces and material response where needed. |
| `appearance` | Refine materials and lighting together. Recheck affected dependencies after every edit within one finite stage budget. |
| `final` | Verify all criteria and selected reference views together. |

Geometry and composition precede this sequence. Each stage has an explicit
1–8 round budget. Structural approval remains mandatory; appearance edits
cannot change geometry, object placement or approved cameras.

Determine semantic regions from part identity, topology, UVs and reference
detail. Scene lighting affects perceived color, roughness, reflections,
emission and which materials need refinement. Do not derive semantic masks
from bright/dark pixels in a lit image.

The service renders the same camera twice after each edit: intended scene
lighting in `images=render` and neutral white illumination in
`images=material_diagnostic`. Inspect both before `scene_review`; diagnostic
inspection is bound to the current iteration and must be repeated after edits.
The diagnostic changes lights/world/exposure only in memory and restores them;
it preserves material slots and textures and does not save a new checkpoint.
For small details, request appropriate render resolution or inspect local crops.
A bright diagnostic alone does not establish reference likeness.

Freeze explicit `scope: "global"` criteria for observable scene-wide goals:
coverage across visible depth layers, focal contrast, shadow readability,
and distribution of emission/illumination where relevant. Choose checks from
the reference; do not reuse a fixed object list or a universal brightness
threshold. `lighting_base`, `appearance` and final include these criteria even
when they are omitted from a stage's `criterionIds`; read
`scene_get.expectedCriterionIds` for the complete active set.

Review global goals before local details. A formerly passing global criterion
that fails prevents checkpoint promotion, regardless of local node gains.
Quantitative display-brightness measures are diagnostic evidence, not fidelity
scores. The service enforces submitted verdicts; the host must still rescan
original references for omissions beyond the frozen criteria.

If a global goal fails, identify the affected regions and material/light
dependency, correct them together, then repeat the full-view check. Compare
candidate renders under consistent camera and frame settings using appearance
search when useful. Keep baseline if no candidate improves it; review any
selected candidate as a regular edit.
