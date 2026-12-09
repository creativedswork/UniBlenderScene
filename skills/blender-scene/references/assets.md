# Four-way topology asset routing during geometry

Route every planned node by geometric topology before construction:

1. **`object` (Organic / curved standalone hero items → 3D Provider)**:
   Characters, creatures, vehicles, statues, furniture with organic upholstery,
   and standalone curved hero props (such as an ornate windmill head or hero
   fountain centerpiece). Requires `scene_asset_strategy`.
2. **`procedural_architecture` (Multi-part buildings & hard-surface structures →
   Blender multi-mesh + modifiers, NO Provider)**:
   Castles, fortresses, towers, curtain walls, bridges, houses, storefronts, and
   architectural shells (`sceneRole: "architecture"`). Never stuff a multi-wing
   or multi-spire building into one single-mesh Provider GLB (voxel budgets turn
   large buildings into melted low-poly blobs). Build crisp architectural
   assemblies directly in Blender using multiple meshes plus modifiers (`Bevel`,
   `Array`, `Solidify`, `Boolean`), decompose large buildings (`targetBox` area
   `>= 8%`) into primary mass + child `part` nodes, and verify contours with
   `kind: "silhouette"` reference checks.
3. **`prototype` vs `procedural_scatter` (Dual-track scatter)**:
   - `prototype` (→ 3D Provider + `Collection Instance`): midground discrete
     assets with prominent individual silhouettes (hero broadleaf/conifer trees,
     signature boulders, ornate streetlamps). Requires `scene_asset_strategy`.
   - `procedural_scatter` (`sceneRole: "scatter_layer"` → Blender Geometry Nodes
     or procedural cluster `Collection Instance`, NO Provider): high-density
     meadow grass, wildflower carpets, pebble beds, and small foliage cover.
4. **`structure` (Continuous terrain & environment fields → Blender procedural,
   NO Provider)**:
   Continuous surfaces (`sceneRole` set to `terrain`, `background_envelope`, or
   `volume_effect`) and small attached `part` trim; preserve existing scene
   geometry as `existing`. Large terrains (`>= 80 m` span, `>= 4 m` relief)
   require `>= 6400` vertices and multi-frequency fractal/ridge/outcrop detail
   rather than smooth Gaussian mounds.

Blender procedural modeling is allowed for `object` or `prototype` nodes only
when discovery establishes no applicable Provider. Never classify discrete
characters, vehicles, or hero props as `structure` or `procedural_architecture`
to bypass the Provider workflow.

For a scene request, the Provider owns object generation and this workflow owns
scene assembly and review. Follow its authentication, cost, reference-image and
output-choice requirements; reuse explicit user decisions within their authorized
scope when its rules permit. Ask only for a required decision that remains
unresolved. Do not add per-asset acceptance or ask whether to continue after a
successful model download. A Provider's standalone delivery recommendation to
inspect the model in Blender becomes the agent's import and inspection work here.
Continue authorized work until the scene reaches `awaiting_review`, final
delivery, or a concrete blocker; report the exact blocker when stopping early.

1. Inspect both the connected tool inventory and the host's available Skill
   catalog, including user-level and plugin Skills. Read candidate Skills and
   their referenced API/CLI entry points before deciding applicability. Evaluate
   the standalone asset subtask: a Skill may exclude scene assembly while still
   supporting image-to-model generation. For example, `canova-3d-creation` can
   expose a controlled CLI without a corresponding MCP generation tool. A Skill
   is a Provider candidate when it supplies the needed 3D operation; names alone
   do not establish applicability.
   For every `object` or `prototype` node, record applicable tool IDs or `skill:<name>` IDs in
   `providers` and the discovery evidence through `scene_asset_strategy`. A known
   candidate with unresolved access, authentication, cost or reference-image
   prerequisites stays pending; it does not become absent. A nonempty Provider
   list without an artifact blocks mutation. Follow the selected Provider's
   instructions; selection, authentication and cost approval belong to the host.
   Do not put credentials in this service.
2. **Crop directly from the supplied reference image (`referenceCrop`)**:
   For any `object` or `prototype` visible in `referenceInventory`, crop a tight
   local patch around that subject from the stored reference image into
   `.canova/runs/<scene-id>/inputs/<node-id>-crop.png` (for example with Python
   `PIL.Image` / `pngjs` or macOS `sips`), inspect the crop, and pass that exact
   crop image to the image-to-3D Provider. For a resolved structural conflict,
   use the view supporting the selected target; keep incompatible auxiliary
   versions out of the Provider's generation inputs. **Never run text-to-image to invent a
   synthetic concept sheet when the subject is visible in the user's reference
   image.** Pass `referenceCrop: { sourceReference, cropBox: [left, top, right,
   bottom], cropPath }` in `scene_asset_strategy`; the service verifies image
   headers, workspace containment, and overlap against `referenceInventory`.
   Explain the object, selected model, format and cost; obtain paid-generation
   approval under the Provider's rules. Pending approval, API failure or
   exhausted credits leave the asset unresolved; they do not establish that no
   Provider exists.
3. After `scene_plan_review` passes, generate independent models using
   [parallel generation](#parallel-generation). Poll each task and download its
   GLB through the Provider's supported tools into a separate
   `.canova/runs/<scene-id>/inputs/<node-id>/` directory. Call
   `scene_asset_strategy` with `nodeId`, discovered `providers`, `evidence`, the
   chosen `provider`, its `taskId` and the local `artifactPath`. The service
   validates workspace containment and the GLB container, and records a SHA-256.
   Never record signed download URLs or API keys. Continue resolving the other
   planned object strategies; all must be resolved before `scene_edit` can import
   and assemble the scene. Report each asset's completion as progress and perform
   the next authorized action in the same turn, without waiting for "continue".
4. Only when both inventories establish no applicable Provider, call
   `scene_asset_strategy` with `providers: []`, `evidence`, and `discovery`:
   `tools` describes the connected tools inspected and their results; `skills`
   describes the Skill catalog and candidate instructions inspected and why
   none applies. An unavailable inventory leaves discovery incomplete; report
   that blocker instead of claiming no Provider. Only then model the object in
   Blender. The service requires both evidence fields, including when reusing a
   saved fallback, but trusts the host's observations; it cannot enumerate the
   host's tools or Skills or certify that its claims are true.
5. Import the recorded GLB through `scene_edit`. Tag each asset root (and, for
   `kind: "prototype"`, either the unlinked prototype collection meshes or each
   `instance_type = "COLLECTION"` `Empty` instance) with `scene_node_id`,
   `provider_task_id` and `provider_asset_sha256` using the
   saved strategy's values. **Keep Provider GLB world scaling uniform**
   (`max(sx, sy, sz) / min(sx, sy, sz) <= 1.35`); never squash or stretch an
   imported asset to force-fit a 2D `targetBox`. Do not mix hand-crafted `bmesh`
   primitives or extra mesh datablocks into a Provider-backed `object` or
   `prototype` node—the service validates mesh ownership, GLB mesh-datablock
   count, and uniform scale ratio before rendering. If a silhouette
   differs from the reference, adjust camera framing, yaw rotation, or distinct
   graph nodes, or regenerate a cleaner asset rather than stuffing procedural
   cones or cubes onto a Provider GLB. Inspect materials, dimensions, origin,
   rotation mode and front/back yaw via `images: "alignment"` during `geometry`;
   follow [Blender code guidance](blender-code.md#imported-glb-checks). Imported
   materials can accompany geometry; material refinement follows composition
   approval. Structural review overrides their appearance on a preview copy;
   preserve imported materials in the working scene. A Provider model is not
   proof of reference likeness.
6. Review the actual render and runtime inspection. A procedural proxy that
   cannot match the object remains a failed geometry criterion. Use Provider
   correction or report the unresolved result; do not silently accept it.

This workflow remains independent of Meshy or any other particular Provider.

## Parallel generation

The host coordinates generation; the scene service does not submit Provider
tasks. Freeze each asset's node ID, description, reference, dimensions, style,
output format and applicable authorization before dispatch. A parent/child
relationship used only for placement does not make generation dependent.
Wait when an asset's input actually requires another asset's generated result.
Within one asset, preserve the Provider's geometry, texture, rigging and animation
dependencies and required user choices.

Use supported asynchronous Provider operations to keep independent tasks in
flight together. Start with at most three active assets, reducing this to the
Provider's documented limit, the host's capacity and the user's authorized scope.
Refill a slot when an asset finishes rather than waiting for the whole batch.
When the Provider permits control to return after submission, the coordinator
records its verified `provider` and `taskId` through `scene_asset_strategy` without
`artifactPath`; this pending record supports resumption but cannot authorize an
edit. Resume recorded tasks instead of submitting them again.

If a Provider requires one asset per session or immediate create-and-wait, keep
that sequence intact. With user-authorized host subagents, use one isolated
[asset worker](orchestration.md#asset-workers) per active asset. A worker follows
the selected Provider Skill for that one asset; it does not coordinate a batch
inside the Provider session. Without compatible async operations or authorized
isolated workers, generate serially and report that limitation. Do not bypass
Provider session, concurrency, cost, reference-choice or recovery requirements.

During asset generation, only the coordinator calls `scene_asset_strategy` and
other scene mutation tools.
Register completed local GLBs as they arrive, in any order, retaining their
node-to-task mapping. Before importing a downloaded GLB into the full scene,
inspect `scene_get images=asset_preflight` with `scopeNodeId=<node-id>` to
compare the four-view GLB render and aspect ratios side-by-side against
`referenceCrop`; reject and regenerate malformed or wrong-proportion assets at
the gate instead of distorting scene layout around them. Keep completed results
if another task fails; follow that Provider's recovery rules without
automatically recreating or canceling tasks.
Continue observing already-running independent tasks within the authorized scope.
Missing, failed or pending assets keep assembly blocked. After every required
asset resolves, use serial `scene_edit` operations to import, tag, place and
inspect the complete scene; never let workers edit the shared Blender scene.
