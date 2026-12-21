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

For a reference-backed coupled appearance plan (`materials_base`,
`lighting_base`, `appearance`, `final`), `appearanceTargets` is required in
`scene_plan` (at least one target; use at least two covering primary material
regions and lighting/atmosphere when applicable) and must be preserved or
updated after `scene_continue` replans. Map the defining visual effects from
[scene interpretation](scene-interpretation.md#identify-the-relationships-that-define-the-look)
to `appearanceTargets` before composition and reuse their IDs.
Each target names an existing appearance criterion, its paired `reference`,
a normalized `targetBox` and a `protectedBox` for a related region that needs
to retain the specified contrast, hue or readability. Write the pass condition
for both regions in the criterion description. For world mode, judge the
selected visual relationship from the paired view at its planned scope.
Use `geometryNodeIds` for openings, blockers or receivers that must be checked
before composition approval. Add `lightingHypotheses` with stable IDs, linked
targets, visible or inferred source status, and reference evidence such as a
shadow boundary, light pool or reflection. Revisit inferred sources when the
render provides contradictory evidence.

Determine semantic regions from part identity, topology, UVs and reference
detail. Scene lighting affects perceived color, roughness, reflections,
emission and which materials need refinement. Do not derive semantic masks
from bright/dark pixels in a lit image.

The service renders the same camera twice after each edit: intended scene
lighting in `images=render` and radiometrically calibrated neutral white
illumination (`Standard` view transform, compositing disabled, scale-invariant
sun+ambient fill) in `images=material_diagnostic`. Inspect both before
`scene_review`; diagnostic inspection is bound to the current iteration and must
be repeated after edits. The diagnostic changes lights/world/color management
only in memory and restores them; it preserves material slots and textures and
does not save a new checkpoint. For small details, request appropriate render
resolution or inspect local crops. A bright diagnostic alone does not establish
reference likeness.

During `materials_base`, `lighting_base`, `appearance` and `final`, inspect
`referenceColorPriors` and `summary.appearanceHealth` (or `scopedSummary.appearanceHealth`
via `scene_get images=none objectOffset=0` when live inspection is needed) before making
the first material or lighting edit so initial values start close to the
reference instead of blind guessing. During `appearance` and `final`, auxiliary
paired cameras render at higher resolution (`960px` / up to `16–32` samples) and
the service computes objective multi-dimensional residual metrics
(`appearanceColorMetrics`): CIELAB `deltaE` across a 4×3 grid and
top/mid/bottom bands, display luma percentiles (`p5/p50/p90/p95/p99`),
dynamic-range `contrastRatio`, local tonal dispersion (`lumaStdRatio`),
highlight coverage (`deltaHighlightFrac`), saturation delta, 8×6 patch luminance
SSIM (`patchSsimMean`), and local detail-gradient ratio (`highFreqRatio`).

### Appearance health, key-light direction & universal PBR detail

- **Inspect real `.blend` state first**: Read `appearanceHealth` (`lights.active` vs
  `zeroEnergyCount`, `world`, `compositor.keyNodes`, `cycles`, and per-material
  `nodeCount`, `mixShaderCount`, `emissionStrength`, `roughnessLinked`, `normalLinked`)
  instead of guessing nonexistent `GLARE`/`SUNBEAMS`/`VOLUME_SCATTER` nodes or stacking
  more patches onto already-stacked (`>=35` nodes / `>=2` `MixShader`) or over-emissive
  (`>=0.15`) materials. Strip and rebuild dirty shader chains cleanly.
- **Match directional light azimuth & key-to-fill contrast**: Infer key-light azimuth and
  elevation directly from lit-vs-shadow splits and cast-shadow direction on curved/vertical
  forms in the reference. Avoid pure backlight (`dotCameraForward > 0`) when camera-facing
  surfaces show lit modeling; distinguish **grazing side-front light**
  (`dotCameraForward ≈ -0.08 to -0.25`, bright sunlit rim + darker sculpted grazing front +
  long lateral cast shadows) from **frontal 3/4 light** (`-0.35 to -0.55`). Balance world
  ambient fill strength against direct key energy to match reference `contrastRatio`,
  `lumaStdRatio`, and `dP5`, and keep `cycles.diffuse_bounces >= 3` with
  `sample_clamp_indirect >= 6.0` (or `0`) for natural multi-bounce GI.
- **Universal PBR micro-detail**: Give major opaque materials multi-scale albedo variation,
  spatially linked `Roughness` (avoiding `flat_roughness`), and physically scaled
  `Bump`/`Normal` micro-relief (avoiding `no_normal_relief`) calibrated to real-world
  meters so both Cycles renders and real-time tiled 3-channel PBR previews read crisply.

Inspect `images=global_diff` (1:1
side-by-side reference, render, and multi-channel residual heatmap with Top-3
hotspots) during `lighting_base`, `appearance`, and `final` and report
open-ended `perceptualGaps` with `rootLayer` (`plan_asset`, `macro_geometry`,
`macro_composition`, `elastic_detail_medium`, `surface_material`, or
`lighting_tone`), `affectedNodeIds` and `affectsCamera`. Severe residual
mismatches cap effective `visualScore` and block automatic acceptance regardless
of subjective score; when `workflowState.recommendedBackprop` points upstream,
use `scene_plan_patch` or cross-stage `scene_revise` (within `backpropBudget`)
rather than forcing downstream lights/materials to compensate for geometry or
planning defects.

For rapid lookdev during intermediate `lighting_base` and `appearance` rounds,
pass `renderScope: "primary_only"` on `scene_edit` to skip auxiliary cameras;
stage acceptance automatically requires a full `all_views` regression render.
When `perceptualGaps` attributes a `blocker` or `major` gap to
`elastic_detail_medium` (missing airborne/medium effects or micro-dressing
defects) within the scene's bounded elastic budget (`elasticCorrectionBudget`),
the next `appearance` edit unlocks only `volume_effect` and `detail_dressing`
nodes while keeping all `subject`, `architecture`, `terrain`, `CAMERA`, and
landmark geometry strictly frozen and re-measuring frozen `referenceChecks`.
Resolved global correction gaps surface in `learning.suggestedRetrospectiveGaps`
for promotion into `visual_checklist` long-term memory skills via
`scene_experience` and `scene_skill_propose`.

Freeze explicit `scope: "global"` criteria for observable scene-wide goals:
coverage across visible depth layers, focal contrast, shadow readability,
and distribution of emission/illumination where relevant. Choose checks from
the reference; do not reuse a fixed object list or a universal brightness
threshold. `lighting_base`, `appearance` and final include these criteria even
when they are omitted from a stage's `criterionIds`; read
`scene_get.expectedCriterionIds` for the complete active set.

From the first color render, compare the full paired frame before local crops.
During `materials_base`, check the planned material relationships in the neutral
diagnostic and the palette under the current scene lighting. Starting with the
first `lighting_base` review, check where the light falls and whether the
target and protected regions read together. When a planned effect includes both
a visible source and its lighting on a receiver, require both before passing.
A formerly passing global criterion that fails prevents checkpoint promotion,
regardless of local node gains.
Quantitative display-brightness measures are diagnostic evidence, not fidelity
scores. The service enforces submitted verdicts; the host must still rescan
original references for omissions beyond the frozen criteria.

For each active target in base lighting, appearance or final review, call
`scene_appearance_evidence` with the current `inspectionId` and `targetId`.
Poll `scene_get images=none`, then read `images=appearance_evidence` with
`appearanceTargetId`. The panel shows target and protected crops from the
reference, current render and previous best when available. If a cause is
unclear, request one diagnostic with that target: `lights_off` takes a linked
`lightId` and the actual Blender light `objectNames`; `compositor_off` tests the
scene with compositing disabled. Compare the two diagnostic columns under the
same render settings. Light-off does not disable emissive geometry. Use the
existing neutral image to inspect material regions. Diagnostics do not spend
an edit round.

Submit `appearanceFindings` with the target ID, returned evidence ID, and
separate `targetPassed` and `protectedPassed` verdicts. Both regions need
passing evidence before the criterion can pass. Use `lightingAssessment` to
record a supported, uncertain or rejected hypothesis with the observed effect.
If a comparison is unavailable, mark the criterion failed and describe what
evidence would resolve it. New renders require fresh evidence.

If a global goal fails, identify the affected regions and material/light
dependency, correct them together, then repeat the full-view check. Compare
2–3 candidate renders under consistent camera and frame settings using
`scene_appearance_search` (which reports per-candidate `colorMetrics` against
the paired reference) instead of blind single-line parameter guessing. Keep
baseline if no candidate improves it; review any selected candidate as a regular
edit.
