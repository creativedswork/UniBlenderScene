# Reference checks

Use these checks for image reconstruction when a visible subject, bounding box,
landmark point, or silhouette edge in the reference can be matched to the same
subject in Blender. Read the original images in attachment order. Draft the
checks and verify their coordinates against each source view before freezing
the plan.

1. In `scene_plan.referenceChecks`, give each check an `id`, stored `reference`
   asset name (`reference` through `reference-6`), Scene Graph `nodeId`, and
   `tolerance`. Record normalized coordinates in `[0, 1]` from the top-left of
   the full reference. Choose the tolerance from the visible precision and
   importance of the feature (typically `0.04–0.08` for boxes and edges).
   In the graph review (`scene_plan_review`), verify that every subject is
   covered across primary and auxiliary views—never rely on a single point to
   represent an entire auxiliary view.
2. **Preferred check — `box` (pixel-accurate mask bounding box)**:
   Supply `kind: "box"` and `targetBox: [left, top, right, bottom]`. Optionally
   supply `objectName` when one Scene Graph node owns multiple instances and the
   check targets a specific instance subtree. The service renders a Workbench
   object-ID segmentation mask for the paired camera and measures the true
   visible `[minX, minY, maxX, maxY]` of the mapped meshes directly—no `Empty`
   landmark is needed or trusted. Tolerance is the maximum absolute edge
   displacement across all four sides. Use `box` checks for key subjects in
   every auxiliary view (`reference-2`..`reference-6`) as well as local feature
   props, signs, stalls, vehicles, and characters so scale, aspect ratio, and
   screen position are all verified simultaneously.
3. **Semantic feature check — `point` (parent-locked landmark)**:
   Supply `kind: "point"`, one `target: [x, y]` position, and a `landmarkId`.
   Create an `Empty` at that exact semantic location on the mapped subject, set
   `empty["scene_landmark_id"]` to the ID, and **parent it directly to the
   mapped mesh/instance hierarchy** (`empty.parent = target_obj`) so it moves
   with the geometry. Unparented `Empty` objects (`parent == None`) or `Empty`
   objects placed outside their parent mesh's bounds are rejected as
   `unmeasurable`. Never unparent or raycast-snap `Empty` objects onto arbitrary
   background surfaces to game numeric error—always move or scale the actual 3D
   subject to match the reference.
4. **Corridor / silhouette check — `edge`**:
   Supply `kind: "edge"`, `side: "left"` or `"right"`, and 2–16 target points
   with strictly increasing interior `y` coordinates. At each `y`, the service
   takes the extreme visible pixel on that side of the mapped node. Tolerance
   is the maximum horizontal error as a fraction of frame width. For a street
   canyon or gap, use separate nodes for the two sides and measure the right
   edge of the left group and the left edge of the right group.

Compose and render each paired camera at the reference aspect ratio, with
square pixels and the render border disabled. Use perspective or orthographic
cameras. Choose visible, opaque surfaces. The diagnostic mask uses solid
Workbench visibility and samples at up to 1024 px on the long side. Leave
transparent surfaces, fog, light beams and reflections to the appearance
review.

During composition and final, read `inspection.summary.referenceMeasurements`
before `scene_review`. Each entry reports the target, measured `actualBox` or
`samples`, and contributing Blender object names. Call `scene_get` with
`images: "alignment"` and `referenceName` to inspect the **blended diagnostic
overlay** (45% original reference image blended directly beneath 55% current
Blender render): cyan rectangles/crosshairs mark frozen targets, amber marks
passing measurements, and bright red marks failing boxes with center-shift
vectors. Use this blended overlay together with object transforms to diagnose
scale, translation, or focal-length mismatches before editing.

The service freezes the checks after graph approval, carries them across
`scene_continue`, and measures them again on composition revalidation and final
review. Missing visibility or incompatible framing produces an unmeasurable
result. For a paused review, explain failed or unmeasurable checks from
`workflowState.pendingDecision` before asking whether to repair or advance.
