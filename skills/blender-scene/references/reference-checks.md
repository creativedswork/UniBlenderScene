# Reference checks

Use these checks for image reconstruction when a visible subject, bounding box,
landmark point, or silhouette edge in the reference can be matched to the same
subject in Blender. Read the original images in attachment order. Draft the
checks and verify their coordinates against each source view before freezing
the plan.

Resolve the target under
[multi-view conflict resolution](scene-interpretation.md#resolve-multi-view-conflicts)
before drafting checks. Bind only compatible selected features to their actual
source views. The tolerance modes below do not select a structural version or
waive a failed check. Existing frozen checks require the owning planning or
refinement workflow to change; do not silently reinterpret their coordinates.

1. In `scene_plan.referenceChecks`, give each check an `id`, stored `reference`
   asset name (`reference` through `reference-6`), Scene Graph `nodeId`, and
   `tolerance`. Record normalized coordinates in `[0, 1]` from the top-left of
   the full reference. Multi-subject reconstructions require at least one
   `kind: "silhouette"` or `kind: "box"` check on every paired reference view
   (`reference` through `reference-N`); plans with only `point` or `edge`
   checks are rejected. For multi-view reconstructions, also declare
   `referenceConsistency`:
   - `"strict_euclidean"`: all views capture one rigid 3D space (CAD, photos,
     or engine renders) and keep their stated tolerances across all cameras.
   - `"primary_anchored"`: auxiliary concept or AI-illustrated views contain
     perspective drift; image 1 (`reference`) enforces 1.0x tolerance while
     auxiliary views automatically scale tolerance by 1.5x (or use
     `pairedReference` Camera-Zone Holons for local close-up views). When an
     auxiliary view contains an explicitly excluded conflict landmark (e.g., an
     AI-hallucinated windmill placed on the wrong flank), also list its box in
     `scene_plan.excludedRegions` so `depth_diff` masks that conflict zone.
   For multi-subject reconstructions (`>= 5` non-group nodes), freeze
   `scene_plan.referenceInventory` first by listing visible `foreground`,
   `midground`, and `background` elements per view with `targetBox`,
   `visualTraits`, `distinctIdentity`, and `nodeId`. The service enforces two
   additional structural guards against `referenceInventory`:
   - **Anti-lumping (`distinctIdentity: true`)**: two visually distinct
     characters, signs, storefronts, or structures in the same view cannot map
     to a single non-holon Scene Graph node.
   - **Prominent-node mask coverage**: every non-background element with
     `targetBox` area `>= 0.02` (2% of frame) on a paired view must have at
     least one `kind: "box"` or `kind: "silhouette"` check on that `(reference,
     nodeId)`. When `M >= 2` prominent elements of the same `prototype` node
     appear in one view, supply `M` separate `box`/`silhouette` checks with
     distinct `objectName` targets so widely separated instances cannot pass via
     one full-screen union bounding box.
   - **Architectural & primary terrain silhouette**: prominent
     `procedural_architecture` (`sceneRole: "architecture"`) nodes AND
     large-scale primary `terrain` (`sceneRole: "terrain"`, `targetBox` area
     `>= 0.35`) on primary `"reference"` MUST include at least one
     `kind: "silhouette"` polygon IoU check (`kind: "box"` alone is rejected so
     rooflines and U-shaped valley horizons cannot collapse into flat boxes or
     isolated stumps), and large buildings (`targetBox` area `>= 0.08`) must
     decompose distinctive sub-structures (e.g., central keep, spires, gates)
     into at least one child `part` node.
   - **Terrain occlusion guard & camera intrinsics**: the visibility pass
     simultaneously tracks `sceneRole: "terrain"` pixels. On eye-level cameras,
     if a foreground hill or ridge buries `> 22%` of a subject's target
     `silhouette` (or clips the lower edge of a `box` check with `> 45%` terrain
     pixels), the check fails immediately with `Terrain occlusion violation`
     even during `geometry`; high-angle overhead aerial cameras (`cam_forward.z
     < -0.42`) automatically exempt interior courtyard ground visible inside
     enclosing walls so builders never add artificial floating courtyard lids.
     Paired cameras must solve true 3D position/orientation with perspective
     `lens` in `[14, 120] mm` and `abs(shift_x), abs(shift_y) <= 0.08`—never
     shift the projection plane to fake 2D alignment.
2. **Contour & slope shape check — `silhouette` (polygon Mask IoU)**:
   Supply `kind: "silhouette"` and `targetPolygon: [[x1, y1], ...]` (4–32
   normalized vertices tracing the visible subject or terrain contour, optional
   `objectName`). The service rasterizes the target polygon and measures pixel
   intersection-over-union (`IoU`) against the rendered object-ID mask, with
   `maxError = 1 - IoU` (typical tolerance `0.20–0.30`, i.e. `IoU >= 0.70–0.80`).
   Use `silhouette` whenever rectangular `box` bounds cannot distinguish shape
   orientation—such as diagonal hillside slopes, castle multi-spire rooflines,
   arches, winding rivers, or asymmetric hero props.
3. **Mask bounding box check — `box` (pixel-accurate `[left, top, right, bottom]`)**:
   Supply `kind: "box"` and `targetBox: [left, top, right, bottom]` (typical
   tolerance `0.04–0.08`, optional `objectName` for a specific instance
   subtree). The service measures the true visible `[minX, minY, maxX, maxY]`
   of the mapped meshes or `Collection Instance` hierarchies directly without
   relying on `Empty` landmarks.
4. **Semantic feature check — `point` (parent-locked landmark, frozen after `geometry`)**:
   Supply `kind: "point"`, one `target: [x, y]` position, and a `landmarkId`.
   Create an `Empty` at that exact semantic feature on the mapped subject in
   `geometry`, set `empty["scene_landmark_id"]` to the ID, and **parent it
   directly to the mapped mesh/instance hierarchy** (`empty.parent = target_obj`).
   Once `geometry` finishes, the stage guard freezes every parented landmark's
   `parent` and `matrix_local`: grid-searching or shifting `Empty` positions
   inside a parent bounding box during `composition` throws a stage violation
   and rolls back.
5. **Corridor / boundary check — `edge`**:
   Supply `kind: "edge"`, `side: "left"` or `"right"`, and 2–16 target points
   with strictly increasing interior `y` coordinates. At each `y`, the service
   takes the extreme visible pixel on that side of the mapped node.

Compose and render each paired camera at the reference aspect ratio, with
square pixels and the render border disabled. Use perspective or orthographic
cameras. Choose visible, opaque surfaces. The diagnostic mask uses solid
Workbench visibility (including `Collection Instance` prototypes) at up to
1024 px on the long side. Leave transparent surfaces, fog, light beams and
reflections to the appearance review.

**Two-tier local & global verification (`geometry` through `final`):** Read
`inspection.summary.referenceMeasurements` in every stage. In **`geometry`**,
call `scene_get` with `images: "local_crops"` (1:1 side-by-side panels of
reference crop, render crop, and 45%/55% local blend per node) to verify local
asset geometry before `geometry` acceptance. In **`composition`** and
**`final`**, call `scene_get` with `images: "alignment"` (full-frame 45%
original reference blended under 55% full-color textured render, with cyan
polygon/box targets and amber/red measured bounds) to verify global framing,
valley horizon contours, and multi-view alignment before stage acceptance.
Coarse primary `silhouette` and `box` checks gate exit from `geometry`; full
tolerances across all views gate `composition` and `final`.

The service freezes the checks after graph approval, carries them across
`scene_continue`, and measures them again on composition revalidation and final
review. Missing visibility or incompatible framing produces an unmeasurable
result. For a paused review, explain failed or unmeasurable checks from
`workflowState.pendingDecision` before asking whether to repair or advance.
