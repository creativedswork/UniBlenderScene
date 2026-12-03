# Open-world holonic decomposition & Generator-Critic waves

Use this workflow alongside [blender-scene](../SKILL.md) whenever a scene meets any open-world or multi-zone condition:

- Estimated horizontal span exceeds **120 m**, or subject scale ratio (e.g. a 2 m prop inside a 1000 m valley) exceeds **1 : 100**.
- The scene contains **3 or more** spatially distinct clusters (e.g. mountain backdrop, river bridge, harbor pier, village square, hilltop citadel).
- **Camera-Zone close-up views**: 3 or more reference images include distinct local feature shots (such as a street-corner food stall, rooftop helipad, or elevated holographic corridor) where local props, signs, and characters need dedicated 1:1 framing alignment—even if total span is under 120 m.
- Dense vegetation, rock, or prop scattering exceeds **200 instances**.

Keep normal single-room, tabletop, or single-landmark requests without distinct local feature zones on the standard single-scene workflow without `holons`.

---

## Select the reference mode

For world construction, use `referenceMode: "world"`. Set the layout criteria
for the parent before planning local zones. Use references to locate shared
terrain, major routes and landmarks, and place inferred areas so the world
fits together. Use camera-zone framing checks for explicitly required views.

### Reconstruction

Before freezing `scene_plan`, inspect whether multiple supplied references come from **one strict Euclidean 3D space** (real photography / CAD / renders of one model) or a **thematic AI concept set** (where alley width, floor count, or distant skyline varies across shots):

Apply the target selected under
[multi-view conflict resolution](scene-interpretation.md#resolve-multi-view-conflicts).
Do not create extra vignettes to preserve incompatible versions of the same
object. Use dedicated `HolonSpec` zones only for genuinely distinct places or
objects established by the references or user decisions. Anchor the shared
substrate and main skyline to the primary reference.

Bind **2–6 `kind: "box"` mask checks** per paired view on compatible selected
targets; never rely on a single `point` Empty. A camera-zone holon improves
local framing but does not exempt contradictory structure from reconciliation.
If a mandatory view has no viable compatible check, resolve that planning
limitation before extracting or constructing child scenes.

---

## Five-stage open-world lifecycle

### Stage 0 — Global holarchy planning (`scene_plan` + `scene_plan_review`)

1. Model the shared foundation as regular `structure` / `object` nodes (`terrain`, `river_channel`, `main_road`, `distant_mountains` with `sceneRole: "background_envelope"`).
2. Model each self-contained sub-region as a `kind: "group"` node in `plan.graph`, set its `plan.assets` entry to `kind: "holon"`, and bind a `HolonSpec` in `plan.holons`:
   - `holonId`: short identifier (`north_village`, `stone_bridge`, `harbor_pier`) used to namespace imported collections and `<holonId>::<childNodeId>` graph IDs.
   - `worldBounds`: 3D `[min, max]` box in parent world meters. Child geometry outside `worldBounds` (+ 0.5 m XY / 1.0 m Z tolerance) blocks `scene_review`.
   - `localOrigin`: `[x, y, z]` world point mapped to `(0, 0, 0)` inside the child scene.
   - `groundMargin`: read-only terrain margin around `worldBounds` (default `4.0` m) so buildings and piers sit flush on real terrain slopes.
   - `pairedReference`: use for a zone whose camera framing is required. This is the optional parent reference asset (`"reference"`..`"reference-6"`) when a holon represents the local zone framed by a specific reference camera (Camera-Zone Holon). `scene_extract_substrate` copies that reference into child slot 0 (`reference`) and locks `Holon_Main_Camera` to the exact translated pose and aspect ratio of the parent's `Reference Camera N`, guaranteeing 1:1 pixel equivalence when assembled back into the parent scene.
   - `ports`: optional boundary connection points (`road`, `gate`, `bridge`, `waterway`, `sightline`, `contact`) with `worldPosition`, `worldDirection`, and `tolerance`. Tag matching child port Empties or meshes with `obj["scene_port_id"] = port.id` and orient local `+Y` along `worldDirection`.
   - `croppedReferences`: optional normalized `[left, top, right, bottom]` crops of parent references so child reviews see crisp local detail instead of tiny distant pixels (up to 5 crops when `pairedReference` occupies slot 0).
3. For a world plan, bind the shared terrain, connections and key sightlines to
   geometry criteria. Bind the cross-zone route and boundary checks to
   composition. Run `scene_plan_review` before any scene mutation.

### Stage 1 — Shared substrate first (`scene_edit` on parent)

Build the continuous world substrate in the parent scene's first geometry edit:

- Continuous heightfield terrain, carved riverbeds/coastlines, continuous road ribbons, primary camera(s), directional `SUN` light, and any `background_envelope` sky/mountain shell (`obj["scene_role"] = "background_envelope"`).
- Review the world layout from above and from a representative ground-level
  position before extracting child substrates. Use the review to correct route,
  scale and sightline problems while the shared foundation is easy to change.

### Stage 2 — Bounded subscene extraction & two-beat `Generator ↔ Critic` waves

1. Call `scene_extract_substrate({ parentSceneId, holonId })` for each planned holon. Poll each child `sceneId` with `scene_get(images="none")` until `job.status === "done"`.
2. Each child scene contains:
   - `Substrate_Reference_Patch` (`scene_substrate_patch = True`): **locked read-only** ground slice. Never delete, move, or edit its vertices; tampering triggers automatic rollback.
   - `Holon_Main_Camera`: auto-framed to cover ~72% of the local bounds.
   - Native-resolution cropped reference images (never upscaled; crop coordinates and pixel dimensions are recorded in each reference `label`).
3. Freeze a focused local `scene_plan` (including `geometry`, `composition`, `materials`, `lighting`, `final`) and pass `scene_plan_review` on each child scene.
4. Advance ready child scenes (`readySceneIds` in `scene_get`) in **two-beat waves**:
   - **Beat A — Generation (`blender-builder` or sequential generator pass)**:
     Read `recentTrajectory` (last 3 compact iteration digests) and `reviewFeedback`, resolve local `object` asset strategies, and execute `scene_edit`. In `composition`, the service automatically generates all five local gray structural views (`review-main/front/side/top/perspective.png`).
   - **Beat B — Independent Verification (`blender-reviewer` or sequential read-only pass)**:
     Inspect `images: "render"` (and `images: "review_views"` during `composition`), check `inspection.summary.holonBoundsCheck` and `inspection.summary.holonPortChecks`, and submit `scene_review`.
   - **Autonomous child composition**: When a child holon scene passes all criteria, reference checks, `holonBoundsCheck`, and `holonPortChecks` in `composition`, it advances to `materials` autonomously without interrupting the user. If a child hits budget exhaustion or two consecutive non-improving rounds, it pauses at `awaiting_review` and surfaces `workflowState.pendingDecision` to the coordinator.
5. **Serial fallback without subagents**: When the host lacks subagents or the user has not authorized them, iterate `readySceneIds` sequentially in the main session—still keeping generation (`scene_edit`) and read-only critique (`scene_get` + `scene_review`) as distinct steps while respecting the 35-image context budget.

### Stage 3 — Native collection assembly (`scene_assemble`)

Once every child holon reaches `completed` (or user-accepted `best_effort`), call `scene_assemble` on the parent scene during `geometry` or `composition` edit:

```json
{
  "sceneId": "scene_<parent>",
  "items": [
    { "holonId": "north_village" },
    { "holonId": "stone_bridge", "transformOffset": { "translation": [0, 0, 0], "rotationZDegrees": 0, "uniformScale": 1 } }
  ]
}
```

`scene_assemble` appends each child's verified `best.blend` natively (`bpy.data.libraries.load`), strips child cameras, sun lights, `background_envelope` shells, and `Substrate_Reference_Patch`, prefixes child datablocks with `<holonId>_` to preserve full Cycles procedural node trees and modifiers, mounts `HolonRoot_<holonId>` at `localOrigin`, and rewrites `scene_node_id` to `<holonId>::<childNodeId>`. Re-calling `scene_assemble` for a revised holon replaces its prior collection idempotently.

### Stage 4 & Stage 5 — Global composition gate, unified atmosphere & delivery

1. Walk the planned route through the assembled world and inspect the parent renders and five-view structural evidence (`background_envelope` shells stay visible in `review-main.png` and are automatically hidden in the four exterior orthographic/perspective views so distant mountain domes never occlude the valley).
2. **Mandatory human gate**: Root-scene `composition` ALWAYS pauses at `awaiting_review` for explicit user confirmation via `scene_review_decision`.
3. Complete unified global `materials`, `lighting` (world sky, height fog / volumetric shafts tagged with `sceneRole: "volume_effect"` and `status: "effect_only"` when meshless), and `final` review, then `scene_bake` and `scene_export`.

---

## Pagination & scoped inspection for large scenes

When `objectCount > 300`, `inspection.summary.objects` prioritizes cameras, lights, landmarks, ports, and root objects (`inventoryTruncated: true`, `nodeBounds` always complete). Use:

- `scene_get({ sceneId, scopeNodeId: "north_village_group", images: "none" })` to inspect only objects under one Scene Graph subtree.
- `scene_get({ sceneId, objectOffset: 300, images: "none" })` to page through remaining objects without overflowing context.

---

## Terrain-masked `Collection Instance` scatter recipe

Never duplicate thousands of independent `bpy.types.Mesh` datablocks for trees, rocks, or grass. Build 1–3 prototype meshes inside an unlinked `Collection` and instantiate `EMPTY` objects (`instance_type = "COLLECTION"`). Both `bake.py` and `export.py` expand collection instances into lightweight glTF nodes sharing a single mesh buffer:

```python
import math
import random
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

depsgraph = bpy.context.evaluated_depsgraph_get()
terrain = bpy.data.objects["Substrate_Reference_Patch"]  # or parent terrain mesh
bvh = BVHTree.FromObject(terrain, depsgraph)

# 1. Create prototype collection (not linked to scene.collection so prototype stays off-stage)
proto_col = bpy.data.collections.get("Pine_Prototype") or bpy.data.collections.new("Pine_Prototype")
if not proto_col.objects:
    bpy.ops.mesh.primitive_cone_add(vertices=8, radius1=1.2, depth=4.5, location=(0, 0, 2.25))
    tree = bpy.context.active_object
    tree.name = "Pine_Proto_Mesh"
    for c in list(tree.users_collection):
        c.objects.unlink(tree)
    proto_col.objects.link(tree)

# 2. Raycast height + slope mask and place Collection Instances
scatter_col = bpy.data.collections.new("Pine_Scatter")
bpy.context.scene.collection.children.link(scatter_col)
rng = random.Random(42)
placed = 0
for i in range(400):
    x, y = rng.uniform(-28.0, 28.0), rng.uniform(-28.0, 28.0)
    hit, normal, _, _ = bvh.ray_cast(Vector((x, y, 200.0)), Vector((0.0, 0.0, -1.0)), 400.0)
    if hit is None or normal.z < math.cos(math.radians(32.0)) or hit.z < 0.5:
        continue
    inst = bpy.data.objects.new(f"Pine_Inst_{placed:04d}", None)
    inst.instance_type = "COLLECTION"
    inst.instance_collection = proto_col
    inst.location = hit
    inst.rotation_euler = (0.0, 0.0, rng.uniform(0.0, math.tau))
    s = rng.uniform(0.85, 1.2)
    inst.scale = (s, s, s)
    inst["scene_node_id"] = "pine_forest"
    scatter_col.objects.link(inst)
    placed += 1
```
