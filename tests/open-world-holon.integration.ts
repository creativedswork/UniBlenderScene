import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PNG } from "pngjs";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BlenderClient } from "../src/service/blender.js";
import { readGlbSummary } from "../src/service/graph-export.js";

type CallFn = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
type PollFn = (id: string, expectedStatus?: string) => Promise<Record<string, any>>;

function makeReferencePng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (width * y + x) * 4;
      png.data[i] = Math.round((x / width) * 200) + 30;
      png.data[i + 1] = Math.round((y / height) * 180) + 40;
      png.data[i + 2] = 140;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

export async function testOpenWorldHolonPipeline(
  call: CallFn,
  poll: PollFn,
  blender: BlenderClient,
  root: string,
  origin: string,
): Promise<Record<string, unknown>> {
  const refPath = join(root, "open-world-overview.png");
  await writeFile(refPath, makeReferencePng(160, 120));

  // 1. Create parent open-world scene
  const created = await call("scene_create", {
    prompt: "Open-world alpine valley with north cottage village, 1000-tree pine grove, 1300m mountain horizon shell, and valley fog",
    reference: { local_path: refPath, file_id: "open-world-ref-1", label: "Valley overview" },
  });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const parentInit = await poll(created.structuredContent!.id as string);
  const parentId = parentInit.id as string;

  // 2. Freeze parent plan with 2 Holons + background_envelope + volume_effect
  const parentPlan = await call("scene_plan", {
    sceneId: parentId,
    summary: "Open-world valley decomposed into shared terrain substrate, north village holon, and pine grove holon",
    criteria: [
      { id: "valley_layout", description: "Terrain, village, and pine grove match valley layout", severity: "blocker" },
    ],
    steps: [
      "Build 120m valley terrain, 1300m horizon envelope, and valley fog volume",
      "Extract and build north_village and pine_grove holons",
      "Assemble verified holons and complete global review and export",
    ],
    visualThreshold: 80,
    referenceAnchors: [
      { id: "village_anchor", description: "North village cluster", targetBox: [0.05, 0.1, 0.95, 0.9] },
      { id: "horizon_anchor", description: "Valley floor and horizon", targetBox: [0.02, 0.05, 0.98, 0.95] },
    ],
    graph: [
      { id: "terrain", label: "Valley Terrain", kind: "object", parentId: null, blenderObjectNames: ["Valley_Terrain"], description: "Shared 120m heightfield terrain", sceneRole: "terrain" },
      { id: "sky_dome", label: "Distant Alps Envelope", kind: "object", parentId: null, blenderObjectNames: ["Distant_Alps_Shell"], description: "1300m curved horizon shell", sceneRole: "background_envelope" },
      { id: "valley_fog", label: "Valley Low Fog", kind: "object", parentId: null, blenderObjectNames: ["Valley_Fog_Volume"], description: "Meshless Principled Volume fog box", status: "effect_only", sceneRole: "volume_effect" },
      { id: "north_group", label: "North Village Holon", kind: "group", parentId: null, blenderObjectNames: [], description: "Cottage and stone gate" },
      { id: "grove_group", label: "Pine Grove Holon", kind: "group", parentId: null, blenderObjectNames: [], description: "1000-tree collection-instanced pine forest" },
    ],
    assets: [
      { nodeId: "terrain", kind: "structure", reason: "Procedural heightfield" },
      { nodeId: "sky_dome", kind: "structure", reason: "Procedural horizon dome" },
      { nodeId: "valley_fog", kind: "structure", reason: "Procedural volume fog" },
      { nodeId: "north_group", kind: "holon", reason: "Delegated to north_village holon subscene" },
      { nodeId: "grove_group", kind: "holon", reason: "Delegated to pine_grove holon subscene" },
    ],
    holons: [
      {
        holonId: "north_village",
        nodeId: "north_group",
        summary: "Stone cottage with Cycles procedural noise shader, bevel modifier, and east road port",
        worldBounds: { min: [-35, -25, -2], max: [-5, 25, 22] },
        localOrigin: [-20, 0, 0],
        groundMargin: 4,
        ports: [
          { id: "road_east", kind: "road", worldPosition: [-5, 0, 0], worldDirection: [1, 0, 0], tolerance: 0.5 },
        ],
        croppedReferences: [
          { sourceReference: "reference", cropBox: [0.1, 0.2, 0.5, 0.7], label: "North village crop" },
        ],
      },
      {
        holonId: "pine_grove",
        nodeId: "grove_group",
        summary: "1000 instanced pine trees sharing one prototype mesh",
        worldBounds: { min: [5, -25, -2], max: [35, 25, 22] },
        localOrigin: [20, 0, 0],
        groundMargin: 4,
      },
    ],
    workflow: {
      stages: [
        { name: "geometry", criterionIds: ["valley_layout"], budget: 4 },
        { name: "composition", criterionIds: ["valley_layout"], budget: 2 },
        { name: "final", criterionIds: ["valley_layout"], budget: 2 },
      ],
    },
  });
  assert.equal(parentPlan.isError, undefined, JSON.stringify(parentPlan.content));
  const parentGraphRev = await call("scene_plan_review", {
    sceneId: parentId,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({
      id,
      passed: true,
      evidence: "Verified open-world holarchy plan",
    })),
    referenceEvidence: [{ reference: "reference", observation: "Overview covers valley, village, and grove" }],
  });
  assert.equal(parentGraphRev.isError, undefined, JSON.stringify(parentGraphRev.content));

  // 3. Stage 1: Build shared substrate (120m subdivided terrain + 1300m background_envelope dome + Principled Volume fog + sun + camera)
  const subEdit = await call("scene_edit", {
    sceneId: parentId,
    code: `
import math
import bpy
from mathutils import Vector

scene = bpy.context.scene
scene.render.resolution_x = 160
scene.render.resolution_y = 120
scene.cycles.samples = 8

for obj in list(scene.objects):
    bpy.data.objects.remove(obj, do_unlink=True)

# 120m x 120m subdivided valley terrain with gentle Z slope
bpy.ops.mesh.primitive_grid_add(x_subdivisions=24, y_subdivisions=24, size=120.0, location=(0, 0, 0))
terrain = bpy.context.active_object
terrain.name = "Valley_Terrain"
terrain["scene_node_id"] = "terrain"
terrain["scene_role"] = "terrain"
for v in terrain.data.vertices:
    v.co.z = 0.015 * abs(v.co.y)
terrain.data.update()

# 1300m curved background_envelope shell (named without 'background'/'wall' to verify scene_role tag handling!)
bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=12, radius=650.0, location=(0, 0, 0))
dome = bpy.context.active_object
dome.name = "Distant_Alps_Shell"
dome.scale = (1.0, 1.0, 0.35)
dome["scene_node_id"] = "sky_dome"
dome["scene_role"] = "background_envelope"

# Volumetric fog cube (Principled Volume only, no surface shader -> exported as effects.fog, omitted from GLB meshes)
bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 6.0))
fog = bpy.context.active_object
fog.name = "Valley_Fog_Volume"
fog.scale = (90.0, 70.0, 12.0)
fog["scene_node_id"] = "valley_fog"
fog["scene_role"] = "volume_effect"
fog_mat = bpy.data.materials.new("Fog_Volume_Mat")
fog_mat.use_nodes = True
nodes = fog_mat.node_tree.nodes
links = fog_mat.node_tree.links
nodes.clear()
out = nodes.new("ShaderNodeOutputMaterial")
vol = nodes.new("ShaderNodeVolumePrincipled")
vol.inputs["Density"].default_value = 0.008
links.new(vol.outputs["Volume"], out.inputs["Volume"])
fog.data.materials.append(fog_mat)

# Directional Sun
sun_data = bpy.data.lights.new("Main_Sun", type="SUN")
sun_data.energy = 3.0
sun = bpy.data.objects.new("Main_Sun", sun_data)
sun.rotation_euler = (math.radians(48), math.radians(15), math.radians(-30))
scene.collection.objects.link(sun)

# Overview Camera
cam_data = bpy.data.cameras.new("Camera")
cam_data.clip_end = 3000.0
cam = bpy.data.objects.new("Camera", cam_data)
cam.location = Vector((0.0, -78.0, 38.0))
cam.rotation_euler = (Vector((0.0, 0.0, 4.0)) - cam.location).to_track_quat("-Z", "Y").to_euler()
scene.collection.objects.link(cam)
scene.camera = cam
`,
  });
  assert.equal(subEdit.isError, undefined, JSON.stringify(subEdit.content));
  const afterSub = await poll(parentId);
  assert.equal(afterSub.iteration, 1);

  // Review iteration 1 in geometry (still keep geometry open? No, let's keep geometry active or advance to composition? Wait: assemble works in BOTH geometry AND composition! Let's review iteration 1 with passed=true so parent advances to composition edit, OR review after assembling! Actually, scene_extract_substrate works as soon as parent.iteration >= 1—let's review iteration 1 with passed=true so parent enters composition edit cleanly!)
  const subRev = await call("scene_review", {
    sceneId: parentId,
    iteration: 1,
    inspectionId: afterSub.inspection.id,
    criteria: [{ id: "valley_layout", passed: true, evidence: "Substrate terrain, horizon shell, and fog volume built" }],
    referenceEvidence: [{ reference: "reference", observation: "Valley terrain base matches", matches: true }],
    observations: [{
      criterionId: "valley_layout",
      nodeId: "terrain",
      referenceView: "reference",
      target: "Shared terrain substrate",
      actual: "120m terrain built",
      evidence: "Rendered",
      sceneEvidence: "Valley_Terrain present",
    }],
    visualScore: 84,
    regressions: [],
    repairable: true,
    nextAction: "Extract and build north_village and pine_grove holons",
  });
  assert.equal(subRev.isError, undefined, JSON.stringify(subRev.content));

  // 4. Extract both child holon substrates
  const extNorth = await call("scene_extract_substrate", { parentSceneId: parentId, holonId: "north_village" });
  assert.equal(extNorth.isError, undefined, JSON.stringify(extNorth.content));
  const childNorthId = extNorth.structuredContent!.id as string;

  const extGrove = await call("scene_extract_substrate", { parentSceneId: parentId, holonId: "pine_grove" });
  assert.equal(extGrove.isError, undefined, JSON.stringify(extGrove.content));
  const childGroveId = extGrove.structuredContent!.id as string;

  const northInit = await poll(childNorthId);
  const groveInit = await poll(childGroveId);

  // Verify north_village sliced terrain dimensions (~38m x 58m = [30 + 2*4, 50 + 2*4]) & cropped reference (64x60px)
  const patchSummary = (northInit.summary.objects as any[]).find((o) => o.name === "Substrate_Reference_Patch");
  assert.ok(patchSummary, "Child holon must contain sliced Substrate_Reference_Patch");
  assert.ok(Math.abs(patchSummary.dimensions[0] - 38) < 1.5, `Expected sliced X ~38m, got ${patchSummary.dimensions[0]}`);
  assert.ok(Math.abs(patchSummary.dimensions[1] - 58) < 1.5, `Expected sliced Y ~58m, got ${patchSummary.dimensions[1]}`);
  assert.equal(northInit.summary.camera, "Holon_Main_Camera");
  assert.match(northInit.reference.label, /64x60px/, "Cropped reference must keep native 64x60 pixel dimensions without upscaling");
  assert.ok(!(northInit.summary.objects as any[]).some((o) => o.name === "Distant_Alps_Shell"), "background_envelope must be excluded from substrate patch");

  // 5. Plan & review north_village child holon
  const northPlan = await call("scene_plan", {
    sceneId: childNorthId,
    summary: "Stone cottage and east road port",
    criteria: [{ id: "cottage_crit", description: "Cottage in bounds and port aligned", severity: "blocker" }],
    steps: ["Build cottage and road port", "Verify local composition and materials"],
    visualThreshold: 80,
    referenceAnchors: [
      { id: "cottage_box", description: "Cottage", targetBox: [0.1, 0.1, 0.9, 0.9] },
      { id: "ground_box", description: "Ground patch", targetBox: [0.02, 0.05, 0.98, 0.95] },
    ],
    graph: [
      { id: "cottage", label: "Stone Cottage", kind: "object", parentId: null, blenderObjectNames: ["Cottage_Main"], description: "Procedural stone cottage" },
    ],
    assets: [{ nodeId: "cottage", kind: "structure", reason: "Procedural cottage" }],
    workflow: {
      stages: [
        { name: "geometry", criterionIds: ["cottage_crit"], budget: 3 },
        { name: "composition", criterionIds: ["cottage_crit"], budget: 2 },
        { name: "final", criterionIds: ["cottage_crit"], budget: 2 },
      ],
    },
  });
  assert.equal(northPlan.isError, undefined, JSON.stringify(northPlan.content));
  await call("scene_plan_review", {
    sceneId: childNorthId,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [{ reference: "reference", observation: "Checked crop" }],
  });

  // 6. Verify Substrate_Reference_Patch tamper protection rolls back tampering!
  await call("scene_edit", {
    sceneId: childNorthId,
    code: `
import bpy
patch = bpy.data.objects["Substrate_Reference_Patch"]
patch.location.z += 5.0
`,
  });
  const tampered = await poll(childNorthId, "failed");
  assert.match(tampered.job.error, /Substrate violation:.*Substrate_Reference_Patch/);
  assert.equal(tampered.iteration, 0, "Tampered edit must roll back iteration cleanly");

  // 7. Verify worldBounds violation blocks geometry review
  await call("scene_edit", {
    sceneId: childNorthId,
    code: `
import bpy
bpy.ops.mesh.primitive_cube_add(size=6.0, location=(25.0, 0.0, 3.0))
cottage = bpy.context.active_object
cottage.name = "Cottage_Main"
cottage["scene_node_id"] = "cottage"
`,
  });
  const outOfBounds = await poll(childNorthId);
  assert.equal(outOfBounds.inspection.summary.holonBoundsCheck.status, "failed");
  assert.equal(outOfBounds.inspection.summary.holonPortChecks[0].status, "unmeasurable");

  const oobReview = await call("scene_review", {
    sceneId: childNorthId,
    iteration: 1,
    inspectionId: outOfBounds.inspection.id,
    criteria: [{ id: "cottage_crit", passed: true, evidence: "Attempt pass despite bounds violation" }],
    referenceEvidence: [{ reference: "reference", observation: "Visible", matches: true }],
    observations: [{
      criterionId: "cottage_crit",
      nodeId: "cottage",
      referenceView: "reference",
      target: "In-bounds cottage",
      actual: "Out of bounds",
      evidence: "Render",
      sceneEvidence: "holonBoundsCheck failed",
    }],
    visualScore: 90,
    regressions: [],
    repairable: true,
    nextAction: "Move cottage to local (0,0,3) and add road_east port",
  });
  assert.equal(oobReview.isError, undefined);
  assert.equal((oobReview.structuredContent as any).stage, "edit", "Out-of-bounds review must stay in geometry edit autonomously");
  assert.equal((oobReview.structuredContent as any).workflowState.phase, "geometry");

  // 8. Repair north_village with Cycles NoiseTexture node tree + Bevel modifier + aligned road_east port
  await call("scene_edit", {
    sceneId: childNorthId,
    code: `
import math
import bpy
from mathutils import Vector

scene = bpy.context.scene
scene.cycles.samples = 8
cottage = bpy.data.objects["Cottage_Main"]
cottage.location = (0.0, 0.0, 3.0)
cottage.scale = (2.2, 2.2, 1.8)

# Bevel modifier (must survive scene_assemble!)
bevel = cottage.modifiers.new(name="StoneBevel", type="BEVEL")
bevel.width = 0.12
bevel.segments = 2

# Cycles procedural material named "SharedNameMat" (pine_grove will ALSO create "SharedNameMat" to test collision-free prefixing!)
mat = bpy.data.materials.new("SharedNameMat")
mat.use_nodes = True
nodes = mat.node_tree.nodes
links = mat.node_tree.links
bsdf = nodes.get("Principled BSDF")
noise = nodes.new("ShaderNodeTexNoise")
noise.inputs["Scale"].default_value = 12.0
links.new(noise.outputs["Fac"], bsdf.inputs["Roughness"])
cottage.data.materials.clear()
cottage.data.materials.append(mat)

# Port Empty at local (15, 0, 0) -> world (-20 + 15, 0, 0) = (-5, 0, 0), local +Y pointing along world +X (rot Z = -90 deg)
port = bpy.data.objects.new("Port_Road_East", None)
port.location = (15.0, 0.0, 0.0)
port.rotation_euler = (0.0, 0.0, -math.pi / 2.0)
port["scene_port_id"] = "road_east"
scene.collection.objects.link(port)

# Frame Holon_Main_Camera so Cottage_Main fills [0.1..0.9] cleanly
cam = bpy.data.objects["Holon_Main_Camera"]
cam.location = Vector((0.0, -18.0, 8.0))
cam.rotation_euler = (Vector((0.0, 0.0, 3.0)) - cam.location).to_track_quat("-Z", "Y").to_euler()
scene.camera = cam
`,
  });
  const northFixed = await poll(childNorthId);
  assert.equal(northFixed.inspection.summary.holonBoundsCheck.status, "passed");
  assert.equal(northFixed.inspection.summary.holonPortChecks[0].status, "passed");

  await call("scene_review", {
    sceneId: childNorthId,
    iteration: 2,
    inspectionId: northFixed.inspection.id,
    criteria: [{ id: "cottage_crit", passed: true, evidence: "In bounds and port aligned" }],
    referenceEvidence: [{ reference: "reference", observation: "Matches crop", matches: true }],
    observations: [{
      criterionId: "cottage_crit",
      nodeId: "cottage",
      referenceView: "reference",
      target: "Cottage in bounds",
      actual: "Passed bounds & port",
      evidence: "Render",
      sceneEvidence: "holonBoundsCheck=passed, holonPortChecks=passed",
    }],
    visualScore: 88,
    regressions: [],
    repairable: false,
    nextAction: "Advance to composition",
  });

  // Composition edit on childNorth -> auto-generates 5 local gray views and autonomously approves composition!
  await call("scene_edit", { sceneId: childNorthId, code: "# keep local framing for composition check" });
  const northComp = await poll(childNorthId);
  assert.equal(northComp.reviewViews.length, 5, "Child composition must auto-generate 5 local gray views");

  // Compute exact projected 2D box of Cottage_Main or use generous matching anchor? Wait: targetBox is [0.1, 0.1, 0.9, 0.9] and MAX_ANCHOR_ERROR is 0.08 -> renderBox within 0.04 of targetBox passes!
  const northCompRev = await call("scene_review", {
    sceneId: childNorthId,
    iteration: 3,
    inspectionId: northComp.inspection.id,
    criteria: [{ id: "cottage_crit", passed: true, evidence: "Local 5-view composition verified" }],
    referenceEvidence: [{ reference: "reference", observation: "Aligned", matches: true }],
    referenceAlignment: [
      { id: "cottage_box", renderBox: [0.12, 0.12, 0.88, 0.88], evidence: "Centered cottage" },
      { id: "ground_box", renderBox: [0.03, 0.06, 0.97, 0.94], evidence: "Ground patch" },
    ],
    observations: [{
      criterionId: "cottage_crit",
      nodeId: "cottage",
      referenceView: "reference",
      target: "5-view verified",
      actual: "5-view verified",
      evidence: "review_views",
      sceneEvidence: "5 views ready",
    }],
    visualScore: 90,
    regressions: [],
    repairable: false,
    nextAction: "Advance to final",
  });
  assert.equal(northCompRev.isError, undefined, JSON.stringify(northCompRev.content));
  assert.equal((northCompRev.structuredContent as any).workflowState.phase, "final", "Child holon must autonomously advance past composition without awaiting_review");
  assert.equal((northCompRev.structuredContent as any).workflowState.compositionApproved, true);

  // Final stage on childNorth -> completed!
  await call("scene_edit", { sceneId: childNorthId, code: "# final child polish" });
  const northFinal = await poll(childNorthId);
  const northDone = await call("scene_review", {
    sceneId: childNorthId,
    iteration: 4,
    inspectionId: northFinal.inspection.id,
    criteria: [{ id: "cottage_crit", passed: true, evidence: "Final child holon verified" }],
    referenceEvidence: [{ reference: "reference", observation: "Final match", matches: true }],
    referenceAlignment: [
      { id: "cottage_box", renderBox: [0.12, 0.12, 0.88, 0.88], evidence: "Centered" },
      { id: "ground_box", renderBox: [0.03, 0.06, 0.97, 0.94], evidence: "Ground" },
    ],
    observations: [{
      criterionId: "cottage_crit",
      nodeId: "cottage",
      referenceView: "reference",
      target: "Completed cottage",
      actual: "Completed",
      evidence: "Render",
      sceneEvidence: "Summary",
    }],
    visualScore: 92,
    regressions: [],
    repairable: false,
    nextAction: "Ready for parent assembly",
  });
  assert.equal((northDone.structuredContent as any).stage, "completed");

  // 9. Build pine_grove child holon with 1,000 Collection Instances sharing ONE prototype mesh!
  assert.equal(groveInit.holonId, "pine_grove");
  await call("scene_plan", {
    sceneId: childGroveId,
    summary: "1000-tree collection-instanced pine grove",
    criteria: [{ id: "grove_crit", description: "1000 trees instanced within bounds", severity: "blocker" }],
    steps: ["Scatter 1000 Collection Instances"],
    visualThreshold: 80,
    graph: [
      { id: "pines", label: "Pine Scatter", kind: "object", parentId: null, blenderObjectNames: ["Pine_Inst_0000"], description: "1000 instanced pines", sceneRole: "scatter_layer" },
    ],
    assets: [{ nodeId: "pines", kind: "structure", reason: "Procedural Collection Instance scatter" }],
    workflow: {
      stages: [
        { name: "geometry", criterionIds: ["grove_crit"], budget: 2 },
        { name: "composition", criterionIds: ["grove_crit"], budget: 2 },
        { name: "final", criterionIds: ["grove_crit"], budget: 2 },
      ],
    },
  });
  await call("scene_plan_review", {
    sceneId: childGroveId,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [],
  });

  await call("scene_edit", {
    sceneId: childGroveId,
    code: `
import math
import bpy

scene = bpy.context.scene
scene.cycles.samples = 4

# Unlinked prototype collection with 1 low-poly cone mesh and colliding material name "SharedNameMat"
proto_col = bpy.data.collections.new("Pine_Prototype")
bpy.ops.mesh.primitive_cone_add(vertices=6, radius1=0.45, depth=2.2, location=(0, 0, 1.1))
proto = bpy.context.active_object
proto.name = "Pine_Proto_Mesh"
mat = bpy.data.materials.new("SharedNameMat")
mat.use_nodes = True
proto.data.materials.append(mat)
for c in list(proto.users_collection):
    c.objects.unlink(proto)
proto_col.objects.link(proto)

# Instantiate 1,000 EMPTY Collection Instances in a 25x40 grid inside [-13..13, -22..22]
scatter_col = bpy.data.collections.new("Pine_Instances")
scene.collection.children.link(scatter_col)
idx = 0
for gx in range(25):
    for gy in range(40):
        x = -12.0 + gx * 1.0
        y = -20.0 + gy * 1.0
        inst = bpy.data.objects.new(f"Pine_Inst_{idx:04d}", None)
        inst.instance_type = "COLLECTION"
        inst.instance_collection = proto_col
        inst.location = (x, y, 0.3)
        inst["scene_node_id"] = "pines"
        scatter_col.objects.link(inst)
        idx += 1
`,
  });
  const groveGeom = await poll(childGroveId);
  assert.equal(groveGeom.inspection.summary.holonBoundsCheck.status, "passed");

  await call("scene_review", {
    sceneId: childGroveId,
    iteration: 1,
    inspectionId: groveGeom.inspection.id,
    criteria: [{ id: "grove_crit", passed: true, evidence: "1000 pine instances built inside bounds" }],
    observations: [{
      criterionId: "grove_crit",
      nodeId: "pines",
      target: "1000 instanced pines",
      actual: "1000 instanced pines",
      evidence: "Render",
      sceneEvidence: "holonBoundsCheck=passed",
    }],
    visualScore: 89,
    regressions: [],
    repairable: false,
    nextAction: "Advance to composition",
  });

  await call("scene_edit", { sceneId: childGroveId, code: "# verify grove local composition" });
  const groveComp = await poll(childGroveId);
  assert.equal(groveComp.reviewViews.length, 5);

  await call("scene_review", {
    sceneId: childGroveId,
    iteration: 2,
    inspectionId: groveComp.inspection.id,
    criteria: [{ id: "grove_crit", passed: true, evidence: "1000 pine instances verified in 5 views" }],
    observations: [{
      criterionId: "grove_crit",
      nodeId: "pines",
      target: "1000 instanced pines",
      actual: "1000 instanced pines",
      evidence: "5-view check",
      sceneEvidence: "holonBoundsCheck=passed",
    }],
    visualScore: 90,
    regressions: [],
    repairable: false,
    nextAction: "Advance to final",
  });
  await call("scene_edit", { sceneId: childGroveId, code: "# finalize pine grove" });
  const groveFinal = await poll(childGroveId);
  const groveDone = await call("scene_review", {
    sceneId: childGroveId,
    iteration: 3,
    inspectionId: groveFinal.inspection.id,
    criteria: [{ id: "grove_crit", passed: true, evidence: "Completed 1000-tree grove" }],
    observations: [{
      criterionId: "grove_crit",
      nodeId: "pines",
      target: "1000 instanced pines",
      actual: "Completed",
      evidence: "Render",
      sceneEvidence: "Summary",
    }],
    visualScore: 90,
    regressions: [],
    repairable: false,
    nextAction: "Ready for parent assembly",
  });
  assert.equal((groveDone.structuredContent as any).stage, "completed");

  // Check readySceneIds now points back to parentId!
  const readyCheck = (await call("scene_get", { sceneId: parentId, images: "none" })).structuredContent as any;
  assert.deepEqual(readyCheck.readySceneIds, [parentId]);

  // 10. Stage 3: Assemble both verified holons into parent scene!
  const assembledCall = await call("scene_assemble", {
    sceneId: parentId,
    items: [
      { holonId: "north_village" },
      { holonId: "pine_grove" },
    ],
  });
  assert.equal(assembledCall.isError, undefined, JSON.stringify(assembledCall.content));
  const assembledParent = await poll(parentId);
  assert.equal(assembledParent.assembledHolons.length, 2);
  assert.equal(assembledParent.summary.inventoryTruncated, true, "1000+ objects must paginate summary.objects");
  assert.ok(assembledParent.summary.objectCount >= 1005);
  assert.ok(assembledParent.summary.nodeBounds.north_group, "nodeBounds must aggregate north_group bounds");
  assert.ok(assembledParent.summary.nodeBounds.grove_group, "nodeBounds must aggregate 1000 collection-instance bounds");

  // Verify pagination & scopeNodeId via scene_get
  const scopedNorth = (await call("scene_get", { sceneId: parentId, scopeNodeId: "north_group", images: "none" })).structuredContent as any;
  assert.ok(scopedNorth.scopedSummary.objects.some((o: any) => o.name === "north_village_Cottage_Main"));
  assert.ok(!scopedNorth.scopedSummary.objects.some((o: any) => o.name.startsWith("pine_grove_Pine_Inst_")));

  const page2 = (await call("scene_get", { sceneId: parentId, objectOffset: 300, images: "none" })).structuredContent as any;
  assert.equal(page2.scopedSummary.objectOffset, 300);
  assert.equal(page2.scopedSummary.objects.length, 300);

  // Inspect assembled parent .blend directly via BlenderClient to verify:
  // - child cameras, suns, and Substrate_Reference_Patch were stripped
  // - Cycles ShaderNodeTexNoise + BEVEL modifier survived intact on north_village_Cottage_Main
  // - Both "SharedNameMat" materials survived as distinct prefixed materials without overwriting each other!
  const parentBlendPath = join(root, ".canova/runs", parentId, "current.blend");
  const blendAudit = await blender.execute(`
bpy.ops.wm.open_mainfile(filepath=${JSON.stringify(parentBlendPath)})
cottage = bpy.data.objects.get("north_village_Cottage_Main")
has_noise = False
if cottage and cottage.data.materials:
    mat = cottage.data.materials[0]
    has_noise = any(n.bl_idname == "ShaderNodeTexNoise" for n in mat.node_tree.nodes)
has_bevel = bool(cottage and any(m.type == "BEVEL" for m in cottage.modifiers))
has_substrate_patch = any(bool(o.get("scene_substrate_patch")) or "Substrate_Reference_Patch" in o.name for o in bpy.data.objects)
cameras = [o.name for o in bpy.context.scene.objects if o.type == "CAMERA"]
suns = [o.name for o in bpy.context.scene.objects if o.type == "LIGHT" and o.data.type == "SUN"]
prefixed_mats = sorted(m.name for m in bpy.data.materials if "SharedNameMat" in m.name)
result = {
    "cottageWorldPos": [round(v, 2) for v in cottage.matrix_world.translation] if cottage else None,
    "cottageNodeId": cottage.get("scene_node_id") if cottage else None,
    "hasNoiseNode": has_noise,
    "hasBevelModifier": has_bevel,
    "hasSubstratePatch": has_substrate_patch,
    "cameras": cameras,
    "suns": suns,
    "prefixedMats": prefixed_mats,
}
`);
  assert.deepEqual(blendAudit.cottageWorldPos, [-20, 0, 3]);
  assert.equal(blendAudit.cottageNodeId, "north_village::cottage");
  assert.equal(blendAudit.hasNoiseNode, true, "Cycles procedural NoiseTexture node tree must survive scene_assemble");
  assert.equal(blendAudit.hasBevelModifier, true, "Bevel modifier stack must survive scene_assemble");
  assert.equal(blendAudit.hasSubstratePatch, false, "Substrate_Reference_Patch must never leak into parent scene");
  assert.deepEqual(blendAudit.cameras, ["Camera"], "Child cameras must not pollute parent scene");
  assert.deepEqual(blendAudit.suns, ["Main_Sun"], "Child sun lights must not duplicate parent sun");
  assert.deepEqual(blendAudit.prefixedMats, ["north_village_SharedNameMat", "pine_grove_SharedNameMat"]);

  // 11. Root composition review MUST still pause at awaiting_review and generate 5 unoccluded views (despite 1300m Distant_Alps_Shell!)
  const parentCompRev = await call("scene_review", {
    sceneId: parentId,
    iteration: 2,
    inspectionId: assembledParent.inspection.id,
    criteria: [{ id: "valley_layout", passed: true, evidence: "Assembled village and 1000-tree grove match overview" }],
    referenceEvidence: [{ reference: "reference", observation: "Complete valley layout", matches: true }],
    referenceAlignment: [
      { id: "village_anchor", renderBox: [0.06, 0.11, 0.94, 0.89], evidence: "Aligned" },
      { id: "horizon_anchor", renderBox: [0.03, 0.06, 0.97, 0.94], evidence: "Aligned" },
    ],
    observations: [{
      criterionId: "valley_layout",
      nodeId: "terrain",
      referenceView: "reference",
      target: "Assembled open-world valley",
      actual: "Assembled",
      evidence: "Render",
      sceneEvidence: "1000+ objects assembled",
    }],
    visualScore: 91,
    regressions: [],
    repairable: false,
    nextAction: "Await user composition approval",
  });
  assert.equal(parentCompRev.isError, undefined, JSON.stringify(parentCompRev.content));
  assert.equal((parentCompRev.structuredContent as any).stage, "awaiting_review", "Root scene composition must ALWAYS require explicit user approval");
  const parentAwaiting = await poll(parentId);
  assert.equal(parentAwaiting.reviewViews.length, 5);

  // Verify review-top.png is NOT occluded by the 1300m Distant_Alps_Shell (has rich structural shading variance)
  void origin;
  const viewsCall = await call("scene_get", { sceneId: parentId, images: "review_views" });
  assert.equal(viewsCall.isError, undefined, JSON.stringify(viewsCall.content));
  const imgBlocks = viewsCall.content.filter((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image");
  assert.equal(imgBlocks.length, 5, "images=review_views must return all 5 structural views");
  const topImgBlock = imgBlocks[3]!;
  const decodedTop = PNG.sync.read(Buffer.from(topImgBlock.data, "base64"));
  let minLuma = 255;
  let maxLuma = 0;
  for (let i = 0; i < decodedTop.data.length; i += 4) {
    const luma = decodedTop.data[i]!;
    if (luma < minLuma) minLuma = luma;
    if (luma > maxLuma) maxLuma = luma;
  }
  assert.ok(maxLuma - minLuma > 25, `Expected unoccluded top view contrast > 25 despite 1300m shell, got ${maxLuma - minLuma}`);

  // Approve root composition -> advance to final -> complete -> export!
  const approved = await call("scene_review_decision", { sceneId: parentId, approved: true });
  assert.equal(approved.isError, undefined, JSON.stringify(approved.content));
  assert.equal((approved.structuredContent as any).workflowState.phase, "final");

  await call("scene_edit", { sceneId: parentId, code: "# final global lighting pass" });
  const parentFinal = await poll(parentId);
  const parentCompleted = await call("scene_review", {
    sceneId: parentId,
    iteration: 3,
    inspectionId: parentFinal.inspection.id,
    criteria: [{ id: "valley_layout", passed: true, evidence: "Final open-world valley complete" }],
    referenceEvidence: [{ reference: "reference", observation: "Final match", matches: true }],
    referenceAlignment: [
      { id: "village_anchor", renderBox: [0.06, 0.11, 0.94, 0.89], evidence: "Aligned" },
      { id: "horizon_anchor", renderBox: [0.03, 0.06, 0.97, 0.94], evidence: "Aligned" },
    ],
    observations: [{
      criterionId: "valley_layout",
      nodeId: "terrain",
      referenceView: "reference",
      target: "Final open-world delivery",
      actual: "Delivered",
      evidence: "Render",
      sceneEvidence: "All holons and fog active",
    }],
    visualScore: 93,
    regressions: [],
    repairable: false,
    nextAction: "Export",
  });
  assert.equal((parentCompleted.structuredContent as any).stage, "completed");

  // 12. Export assembled open-world scene & verify shared-mesh GLB instancing + effect_only volume export!
  const expCall = await call("scene_export", { sceneId: parentId });
  assert.equal(expCall.isError, undefined, JSON.stringify(expCall.content));
  const exported = await poll(parentId);

  const glbPath = join(root, ".canova/runs", parentId, "artifacts", "3", "final.glb");
  const glbSummary = readGlbSummary(glbPath);
  const pineNodesInGlb = glbSummary.nodes.filter((n) => n.extras?.scene_node_id === "pine_grove::pines" && n.mesh !== undefined);
  const distinctPineMeshIndices = new Set(pineNodesInGlb.map((n) => n.mesh));
  assert.equal(pineNodesInGlb.length, 1000, "All 1,000 Collection Instance pines must export as renderable glTF nodes");
  assert.equal(distinctPineMeshIndices.size, 1, "All 1,000 pine glTF nodes must share ONE glTF mesh buffer");
  assert.ok(glbSummary.meshCount <= 10, `Expected <= 10 total meshes in final.glb, got ${glbSummary.meshCount}`);

  const graphJsonUrl = exported.artifacts.find((a: any) => a.name === "scene-graph.json").url;
  const exportedGraph = await (await fetch(graphJsonUrl)).json() as { nodes: { id: string; status: string; gltfNodeIndices: number[] }[] };
  assert.equal(exportedGraph.nodes.find((n) => n.id === "valley_fog")?.status, "effect_only", "Volume-only node must export as effect_only");
  assert.equal(exportedGraph.nodes.find((n) => n.id === "north_group")?.status, "renderable");
  assert.equal(exportedGraph.nodes.find((n) => n.id === "grove_group")?.status, "renderable");
  assert.equal(exportedGraph.nodes.find((n) => n.id === "pine_grove::pines")?.gltfNodeIndices.length, 1000);

  return {
    parentId,
    childNorthId,
    childGroveId,
    pineInstanceNodes: pineNodesInGlb.length,
    sharedMeshCount: distinctPineMeshIndices.size,
    totalGlbMeshes: glbSummary.meshCount,
  };
}

function makeSolidReferencePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height * 4; i += 4) {
    png.data[i] = rgb[0];
    png.data[i + 1] = rgb[1];
    png.data[i + 2] = rgb[2];
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

export async function testCameraZoneHolonAndMaskBoxAlignment(
  call: CallFn,
  poll: PollFn,
  root: string,
): Promise<Record<string, unknown>> {
  const ref1Path = join(root, "cz-main-corridor.png");
  const ref2Path = join(root, "cz-diner-corner.png");
  await writeFile(ref1Path, makeSolidReferencePng(160, 120, [20, 220, 240]));
  await writeFile(ref2Path, makeSolidReferencePng(160, 120, [230, 20, 190]));

  // 1. Create 2-view parent scene (main corridor + local diner corner close-up)
  const created = await call("scene_create", {
    prompt: "Cyberpunk corridor with main tower and corner diner close-up",
    references: [
      { local_path: ref1Path, file_id: "cz-ref-1", label: "Main corridor" },
      { local_path: ref2Path, file_id: "cz-ref-2", label: "Diner corner" },
    ],
  });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const parentInit = await poll(created.structuredContent!.id as string);
  const parentId = parentInit.id as string;

  // 2. Plan parent scene with Camera-Zone Holon (pairedReference: "reference-2") + point & box referenceChecks
  const parentPlan = await call("scene_plan", {
    sceneId: parentId,
    summary: "Main tower on Camera 1 and Camera-Zone Holon diner_corner locked to Camera 2",
    criteria: [
      { id: "cyber_layout", description: "Main tower and diner stall align across paired cameras", severity: "blocker" },
    ],
    steps: [
      "Build street substrate, main tower, and Reference Camera 1 & 2",
      "Extract diner_corner holon locked to reference-2 and align mask boxes",
      "Assemble diner_corner and verify parent Camera 1 & Camera 2 checks",
    ],
    visualThreshold: 80,
    referenceAnchors: [
      { id: "tower_anchor", description: "Main tower silhouette", targetBox: [0.35, 0.30, 0.65, 0.70] },
      { id: "street_anchor", description: "Street corridor floor", targetBox: [0.05, 0.50, 0.95, 0.95] },
    ],
    referenceChecks: [
      {
        id: "tower_center_pt",
        kind: "point",
        reference: "reference",
        nodeId: "main_tower",
        landmarkId: "tower_peak",
        target: [0.5, 0.5],
        tolerance: 0.06,
      },
      {
        id: "diner_stall_box",
        kind: "box",
        reference: "reference-2",
        nodeId: "diner_group",
        targetBox: [0.35, 0.30, 0.65, 0.70],
        tolerance: 0.05,
      },
    ],
    graph: [
      { id: "street", label: "Street Slab", kind: "object", parentId: null, blenderObjectNames: ["Street_Slab"], description: "Shared street ground", sceneRole: "terrain" },
      { id: "main_tower", label: "Main Tower", kind: "object", parentId: null, blenderObjectNames: ["Main_Tower"], description: "Primary corridor tower" },
      { id: "diner_group", label: "Diner Group", kind: "group", parentId: null, blenderObjectNames: [], description: "Corner diner close-up holon" },
    ],
    holons: [
      {
        holonId: "diner_corner",
        nodeId: "diner_group",
        summary: "Diner Corner Camera-Zone locked to Reference Camera 2",
        worldBounds: { min: [14, -6, 0], max: [26, 6, 8] },
        localOrigin: [20, 0, 0],
        pairedReference: "reference-2",
        groundMargin: 2.0,
      },
    ],
    assets: [
      { nodeId: "street", kind: "structure", reason: "Procedural street slab" },
      { nodeId: "main_tower", kind: "structure", reason: "Procedural main tower" },
      { nodeId: "diner_group", kind: "holon", reason: "Camera-zone holon diner stall" },
    ],
    workflow: {
      stages: [
        { name: "geometry", criterionIds: ["cyber_layout"], budget: 3 },
        { name: "composition", criterionIds: ["cyber_layout"], budget: 4 },
        { name: "final", criterionIds: ["cyber_layout"], budget: 2 },
      ],
    },
  });
  assert.equal(parentPlan.isError, undefined, JSON.stringify(parentPlan.content));
  const parentPlanRev = await call("scene_plan_review", {
    sceneId: parentId,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [
      { reference: "reference", observation: "Main tower centered in corridor" },
      { reference: "reference-2", observation: "Diner stall centered in [0.35, 0.30, 0.65, 0.70]" },
    ],
  });
  assert.equal(parentPlanRev.isError, undefined, JSON.stringify(parentPlanRev.content));

  // 3. Build parent substrate + paired cameras + deliberately UNPARENTED landmark Empty (simulating raycast Empty gaming!)
  await call("scene_edit", {
    sceneId: parentId,
    code: `
import math
import bpy

scene = bpy.context.scene
scene.render.resolution_x = 160
scene.render.resolution_y = 120
scene.cycles.samples = 4

for obj in list(bpy.data.objects):
    bpy.data.objects.remove(obj, do_unlink=True)

bpy.ops.mesh.primitive_cube_add(size=1.0, location=(10.0, 0.0, -0.1))
street = bpy.context.active_object
street.name = "Street_Slab"
street.scale = (60.0, 20.0, 0.2)
street["scene_node_id"] = "street"

bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 2.0))
tower = bpy.context.active_object
tower.name = "Main_Tower"
tower.scale = (2.12, 0.40, 2.12)
tower["scene_node_id"] = "main_tower"

# Anti-cheat test: unparented Empty with scene_node_id="main_tower" placed right on target [0.5, 0.5] front surface!
cheat = bpy.data.objects.new("Cheat_Peak", None)
cheat.location = (0.0, -0.20, 2.0)
cheat["scene_node_id"] = "main_tower"
cheat["scene_landmark_id"] = "tower_peak"
scene.collection.objects.link(cheat)

cam1_data = bpy.data.cameras.new("Reference Camera 1")
cam1_data.lens = 50.0
cam1_data.sensor_width = 36.0
cam1 = bpy.data.objects.new("Reference Camera 1", cam1_data)
cam1.location = (0.0, -10.0, 2.0)
cam1.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
scene.collection.objects.link(cam1)

cam2_data = bpy.data.cameras.new("Reference Camera 2")
cam2_data.lens = 50.0
cam2_data.sensor_width = 36.0
cam2 = bpy.data.objects.new("Reference Camera 2", cam2_data)
cam2.location = (20.0, -10.0, 2.0)
cam2.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
scene.collection.objects.link(cam2)

scene.camera = cam1

sun_data = bpy.data.lights.new("Cyber_Sun", type="SUN")
sun_data.energy = 2.5
sun = bpy.data.objects.new("Cyber_Sun", sun_data)
sun.location = (5.0, -8.0, 12.0)
scene.collection.objects.link(sun)
`,
  });
  const parentSub = await poll(parentId);
  const parentSubRev = await call("scene_review", {
    sceneId: parentId,
    iteration: 1,
    inspectionId: parentSub.inspection.id,
    criteria: [{ id: "cyber_layout", passed: true, evidence: "Substrate street, main tower, and paired cameras built" }],
    referenceEvidence: [
      { reference: "reference", observation: "Main tower centered", matches: true },
      { reference: "reference-2", observation: "Diner corner substrate ready", matches: true },
    ],
    observations: [{
      criterionId: "cyber_layout",
      nodeId: "street",
      referenceView: "reference",
      target: "Street substrate and paired cameras",
      actual: "Built",
      evidence: "Render",
      sceneEvidence: "Street_Slab and Main_Tower present",
    }],
    visualScore: 84,
    regressions: [],
    repairable: false,
    nextAction: "Extract and build diner_corner holon",
  });
  assert.equal(parentSubRev.isError, undefined, JSON.stringify(parentSubRev.content));

  // 4. Extract diner_corner Camera-Zone Holon -> verify pairedReference slot 0 & locked Holon_Main_Camera
  const extracted = await call("scene_extract_substrate", { parentSceneId: parentId, holonId: "diner_corner" });
  assert.equal(extracted.isError, undefined, JSON.stringify(extracted.content));
  const childId = (extracted.structuredContent as any).id as string;
  const childInit = await poll(childId);
  assert.equal(childInit.references.length, 1);
  assert.match(childInit.references[0].label, /\[Paired reference-2\] Diner corner/, "Child slot 0 must inherit pairedReference (reference-2)");
  assert.equal(childInit.substratePatch.lockedCameraName, "Holon_Main_Camera");

  // 5. Plan child scene with node-level box check AND objectName-scoped box check
  const childPlan = await call("scene_plan", {
    sceneId: childId,
    summary: "Diner counter and sign aligned to locked Camera 2 perspective",
    criteria: [{ id: "diner_crit", description: "Counter and sign fill target boxes", severity: "blocker" }],
    steps: ["Build Diner_Counter and Diner_Sign within bounds and align mask boxes"],
    visualThreshold: 80,
    referenceAnchors: [
      { id: "stall_anchor", description: "Diner stall", targetBox: [0.35, 0.30, 0.65, 0.70] },
      { id: "sign_anchor", description: "Diner top sign", targetBox: [0.425, 0.30, 0.575, 0.40] },
    ],
    referenceChecks: [
      {
        id: "diner_stall_local_box",
        kind: "box",
        reference: "reference",
        nodeId: "stall",
        targetBox: [0.35, 0.30, 0.65, 0.70],
        tolerance: 0.05,
      },
      {
        id: "sign_subbox",
        kind: "box",
        reference: "reference",
        nodeId: "stall",
        objectName: "Diner_Sign",
        targetBox: [0.425, 0.30, 0.575, 0.40],
        tolerance: 0.05,
      },
    ],
    graph: [
      { id: "stall", label: "Diner Stall", kind: "object", parentId: null, blenderObjectNames: ["Diner_Counter", "Diner_Sign"], description: "Procedural diner counter and neon sign" },
    ],
    assets: [{ nodeId: "stall", kind: "structure", reason: "Procedural diner counter + sign" }],
    workflow: {
      stages: [
        { name: "geometry", criterionIds: ["diner_crit"], budget: 3 },
        { name: "composition", criterionIds: ["diner_crit"], budget: 4 },
        { name: "final", criterionIds: ["diner_crit"], budget: 2 },
      ],
    },
  });
  assert.equal(childPlan.isError, undefined, JSON.stringify(childPlan.content));
  const childPlanRev = await call("scene_plan_review", {
    sceneId: childId,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [{ reference: "reference", observation: "Diner counter + top sign in [0.35, 0.30, 0.65, 0.70]" }],
  });
  assert.equal(childPlanRev.isError, undefined, JSON.stringify(childPlanRev.content));

  // 6. Attempt to tamper with locked Holon_Main_Camera -> must fail and roll back cleanly!
  const tamperEdit = await call("scene_edit", {
    sceneId: childId,
    code: `
import bpy
bpy.data.objects["Holon_Main_Camera"].location.x += 4.0
`,
  });
  assert.equal(tamperEdit.isError, undefined, JSON.stringify(tamperEdit.content));
  const camTampered = await poll(childId, "failed");
  assert.match(camTampered.job.error, /Substrate violation: paired camera Holon_Main_Camera/);
  assert.equal(camTampered.iteration, 0);

  // 7. Build Diner_Counter + Diner_Sign deliberately offset by X = -2.0m first
  await call("scene_edit", {
    sceneId: childId,
    code: `
import bpy

scene = bpy.context.scene
scene.cycles.samples = 4

bpy.ops.mesh.primitive_cube_add(size=1.0, location=(-2.0, 0.0, 1.735))
counter = bpy.context.active_object
counter.name = "Diner_Counter"
counter.scale = (2.12, 0.40, 1.59)
counter["scene_node_id"] = "stall"

bpy.ops.mesh.primitive_cube_add(size=1.0, location=(-2.0, 0.0, 2.794))
sign = bpy.context.active_object
sign.name = "Diner_Sign"
sign.scale = (1.06, 0.40, 0.53)
sign["scene_node_id"] = "stall"
`,
  });
  const childGeom = await poll(childId);
  assert.equal(childGeom.inspection.summary.holonBoundsCheck.status, "passed");

  // Advance child from geometry -> composition
  await call("scene_review", {
    sceneId: childId,
    iteration: 1,
    inspectionId: childGeom.inspection.id,
    criteria: [{ id: "diner_crit", passed: true, evidence: "Geometry created" }],
    referenceEvidence: [{ reference: "reference", observation: "Geometry ready", matches: true }],
    observations: [{
      criterionId: "diner_crit",
      nodeId: "stall",
      referenceView: "reference",
      target: "Diner geometry",
      actual: "Created",
      evidence: "Render",
      sceneEvidence: "In bounds",
    }],
    visualScore: 85,
    regressions: [],
    repairable: false,
    nextAction: "Enter composition",
  });

  // Run composition measurement on misaligned stall -> must report failed box checks!
  await call("scene_edit", { sceneId: childId, code: "# evaluate misaligned box checks" });
  const childMisaligned = await poll(childId);
  const misalignedChecks = childMisaligned.inspection.summary.referenceMeasurements as any[];
  assert.equal(misalignedChecks.length, 2);
  assert.equal(misalignedChecks[0].status, "failed", "Shifted stall must fail kind=box check");
  assert.ok(misalignedChecks[0].maxError > 0.2, `Expected maxError > 0.2, got ${misalignedChecks[0].maxError}`);

  // Verify images="alignment" returns 45% magenta-reference blended overlay PNG!
  const alignRes = await call("scene_get", { sceneId: childId, images: "alignment", referenceName: "reference" });
  assert.equal(alignRes.isError, undefined, JSON.stringify(alignRes.content));
  const alignImgBlock = alignRes.content.find((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image");
  assert.ok(alignImgBlock, "images=alignment must return an overlay PNG");
  const decodedOverlay = PNG.sync.read(Buffer.from(alignImgBlock.data, "base64"));
  assert.deepEqual([decodedOverlay.width, decodedOverlay.height], [160, 120]);
  // Corner pixel (4, 4) blends dark render background with solid magenta [230, 20, 190] at 45%
  const cornerIdx = (160 * 4 + 4) * 4;
  const cr = decodedOverlay.data[cornerIdx]!;
  const cg = decodedOverlay.data[cornerIdx + 1]!;
  const cb = decodedOverlay.data[cornerIdx + 2]!;
  assert.ok(cr >= 95 && cb >= 75 && cr - cg >= 50, `Expected 45% magenta blend at corner, got RGB=(${cr},${cg},${cb})`);

  // Reject misaligned composition review, then slide Diner_Counter & Diner_Sign to X = 0.0m!
  const childMisalignedRev = await call("scene_review", {
    sceneId: childId,
    iteration: 2,
    inspectionId: childMisaligned.inspection.id,
    criteria: [{ id: "diner_crit", passed: false, evidence: "Shifted left by 2m" }],
    referenceEvidence: [{ reference: "reference", observation: "Shifted left", matches: false }],
    referenceAlignment: [
      { id: "stall_anchor", renderBox: [0.07, 0.30, 0.37, 0.70], evidence: "Shifted left" },
      { id: "sign_anchor", renderBox: [0.14, 0.30, 0.29, 0.40], evidence: "Shifted left" },
    ],
    observations: [{
      criterionId: "diner_crit",
      nodeId: "stall",
      referenceView: "reference",
      target: "[0.35, 0.30, 0.65, 0.70]",
      actual: JSON.stringify(misalignedChecks[0].actualBox),
      evidence: "Alignment overlay",
      sceneEvidence: "X=-2.0",
      reason: "Shifted 2m left of camera center",
      correction: "Set Diner_Counter and Diner_Sign location.x = 0.0",
      acceptance: "Both mask boxes pass within 0.05 tolerance",
    }],
    visualScore: 65,
    regressions: [],
    repairable: true,
    nextAction: "Move Diner_Counter and Diner_Sign to X=0.0",
  });
  assert.equal(childMisalignedRev.isError, undefined, JSON.stringify(childMisalignedRev.content));

  const fixChildEdit = await call("scene_edit", {
    sceneId: childId,
    code: `
import bpy
bpy.data.objects["Diner_Counter"].location.x = 0.0
bpy.data.objects["Diner_Sign"].location.x = 0.0
`,
  });
  assert.equal(fixChildEdit.isError, undefined, JSON.stringify(fixChildEdit.content));
  const childAligned = await poll(childId);
  const alignedChecks = childAligned.inspection.summary.referenceMeasurements as any[];
  assert.equal(alignedChecks[0].status, "passed", JSON.stringify(alignedChecks[0]));
  assert.equal(alignedChecks[1].status, "passed", JSON.stringify(alignedChecks[1]));
  const childActualBox = alignedChecks[0].actualBox as [number, number, number, number];

  // Advance child composition -> final -> completed autonomously
  await call("scene_review", {
    sceneId: childId,
    iteration: 3,
    inspectionId: childAligned.inspection.id,
    criteria: [{ id: "diner_crit", passed: true, evidence: "Counter and sign mask boxes aligned" }],
    referenceEvidence: [{ reference: "reference", observation: "Aligned", matches: true }],
    referenceAlignment: [
      { id: "stall_anchor", renderBox: childActualBox, evidence: "Aligned" },
      { id: "sign_anchor", renderBox: alignedChecks[1].actualBox, evidence: "Aligned" },
    ],
    observations: [{
      criterionId: "diner_crit",
      nodeId: "stall",
      referenceView: "reference",
      target: "[0.35, 0.30, 0.65, 0.70]",
      actual: JSON.stringify(childActualBox),
      evidence: "Alignment overlay",
      sceneEvidence: "X=0.0",
    }],
    visualScore: 92,
    regressions: [],
    repairable: false,
    nextAction: "Proceed to final",
  });
  await call("scene_edit", { sceneId: childId, code: "# final child pass" });
  const childFinal = await poll(childId);
  const childDone = await call("scene_review", {
    sceneId: childId,
    iteration: 4,
    inspectionId: childFinal.inspection.id,
    criteria: [{ id: "diner_crit", passed: true, evidence: "Final child holon ready" }],
    referenceEvidence: [{ reference: "reference", observation: "Aligned", matches: true }],
    referenceAlignment: [
      { id: "stall_anchor", renderBox: childActualBox, evidence: "Aligned" },
      { id: "sign_anchor", renderBox: alignedChecks[1].actualBox, evidence: "Aligned" },
    ],
    observations: [{
      criterionId: "diner_crit",
      nodeId: "stall",
      referenceView: "reference",
      target: "Final diner corner",
      actual: "Complete",
      evidence: "Render",
      sceneEvidence: "Verified",
    }],
    visualScore: 94,
    regressions: [],
    repairable: false,
    nextAction: "Assemble into parent",
  });
  assert.equal((childDone.structuredContent as any).stage, "completed");

  // 8. Assemble diner_corner into parent scene (now in composition, so referenceMeasurements run immediately!)
  const asm = await call("scene_assemble", {
    sceneId: parentId,
    items: [{ holonId: "diner_corner", childSceneId: childId }],
  });
  assert.equal(asm.isError, undefined, JSON.stringify(asm.content));
  const parentComp1 = await poll(parentId);
  const parentMeas1 = parentComp1.inspection.summary.referenceMeasurements as any[];
  const ptMeas1 = parentMeas1.find((m) => m.id === "tower_center_pt")!;
  const boxMeas1 = parentMeas1.find((m) => m.id === "diner_stall_box")!;

  assert.equal(ptMeas1.status, "unmeasurable", "Unparented raycast-cheated Empty MUST be rejected");
  assert.match(ptMeas1.reason ?? "", /must be parented to a mapped object/);
  assert.equal(boxMeas1.status, "passed", JSON.stringify(boxMeas1));
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(boxMeas1.actualBox[i] - childActualBox[i]!) <= 0.01,
      `Parent Camera 2 box ${JSON.stringify(boxMeas1.actualBox)} must match child Holon_Main_Camera box ${JSON.stringify(childActualBox)} 1:1`,
    );
  }

  // Reject unmeasurable point check, then properly parent Cheat_Peak to Main_Tower -> both checks pass!
  const parentRejRev = await call("scene_review", {
    sceneId: parentId,
    iteration: 2,
    inspectionId: parentComp1.inspection.id,
    criteria: [{ id: "cyber_layout", passed: false, evidence: "Landmark Empty unparented" }],
    referenceEvidence: [
      { reference: "reference", observation: "Tower landmark unparented", matches: true },
      { reference: "reference-2", observation: "Diner stall aligned 1:1", matches: true },
    ],
    referenceAlignment: [
      { id: "tower_anchor", renderBox: [0.35, 0.30, 0.65, 0.70], evidence: "Aligned" },
      { id: "street_anchor", renderBox: [0.05, 0.50, 0.95, 0.95], evidence: "Aligned" },
    ],
    observations: [{
      criterionId: "cyber_layout",
      nodeId: "main_tower",
      referenceView: "reference",
      target: "Parented landmark",
      actual: "Unparented Empty",
      evidence: "referenceMeasurements",
      sceneEvidence: ptMeas1.reason,
      reason: "Cheat_Peak has parent=None",
      correction: "Parent Cheat_Peak directly to Main_Tower",
      acceptance: "tower_center_pt status becomes passed",
    }],
    visualScore: 86,
    regressions: [],
    repairable: true,
    nextAction: "Parent Cheat_Peak directly to Main_Tower",
  });
  assert.equal(parentRejRev.isError, undefined, JSON.stringify(parentRejRev.content));
  const parentPaused = await poll(parentId);
  const rejDec = await call("scene_review_decision", {
    sceneId: parentId,
    approved: false,
    reviewId: parentPaused.workflowState.pendingDecision.reviewId,
    feedback: "Parent Cheat_Peak directly to Main_Tower",
  });
  assert.equal(rejDec.isError, undefined, JSON.stringify(rejDec.content));

  const fixParentEdit = await call("scene_edit", {
    sceneId: parentId,
    code: `
import bpy
tower = bpy.data.objects["Main_Tower"]
peak = bpy.data.objects["Cheat_Peak"]
world_mat = peak.matrix_world.copy()
peak.parent = tower
peak.matrix_parent_inverse = tower.matrix_world.inverted()
peak.matrix_world = world_mat
`,
  });
  assert.equal(fixParentEdit.isError, undefined, JSON.stringify(fixParentEdit.content));
  const parentComp2 = await poll(parentId);
  const parentMeas2 = parentComp2.inspection.summary.referenceMeasurements as any[];
  assert.equal(parentMeas2.find((m) => m.id === "tower_center_pt")!.status, "passed");
  assert.equal(parentMeas2.find((m) => m.id === "diner_stall_box")!.status, "passed");

  return {
    parentId,
    childId,
    childActualBox,
    parentActualBox: boxMeas1.actualBox,
    antiCheatVerified: true,
    blendedOverlayCornerRgb: [cr, cg, cb],
  };
}

export async function testReferenceReconstructionV3Pipeline(
  call: CallFn,
  poll: PollFn,
  blenderClient: BlenderClient,
  root: string,
): Promise<Record<string, unknown>> {
  const scratchDir = join(root, "v3-glb-fixtures");
  await mkdir(scratchDir, { recursive: true });
  const srcCastleGlb = join(scratchDir, "castle_hero.glb");
  const srcTreeGlb = join(scratchDir, "tree_proto.glb");

  // Generate 2 real Khronos GLB 2.0 assets via Blender (warm-sandstone castle + emerald-green tree prototype)
  await blenderClient.execute(`
import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 0.0))
castle = bpy.context.active_object
castle.name = "HeroCastleMesh"
mat_c = bpy.data.materials.new("SandstoneMat")
mat_c.use_nodes = True
bsdf_c = mat_c.node_tree.nodes.get("Principled BSDF")
if bsdf_c:
    bsdf_c.inputs["Base Color"].default_value = (0.92, 0.55, 0.18, 1.0)
mat_c.diffuse_color = (0.92, 0.55, 0.18, 1.0)
castle.data.materials.append(mat_c)
bpy.ops.export_scene.gltf(filepath=${JSON.stringify(srcCastleGlb)}, export_format="GLB", use_selection=False)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cone_add(vertices=8, radius1=0.45, depth=1.6, location=(0.0, 0.0, 0.8))
tree = bpy.context.active_object
tree.name = "ConiferProtoMesh"
mat_t = bpy.data.materials.new("FoliageMat")
mat_t.use_nodes = True
bsdf_t = mat_t.node_tree.nodes.get("Principled BSDF")
if bsdf_t:
    bsdf_t.inputs["Base Color"].default_value = (0.12, 0.78, 0.25, 1.0)
mat_t.diffuse_color = (0.12, 0.78, 0.25, 1.0)
tree.data.materials.append(mat_t)
bpy.ops.export_scene.gltf(filepath=${JSON.stringify(srcTreeGlb)}, export_format="GLB", use_selection=False)
result = {"ok": True}
`);

  const refDir = join(root, "v3-refs");
  await mkdir(refDir, { recursive: true });
  const ref1Path = join(refDir, "meadow-main.png");
  const ref2Path = join(refDir, "meadow-side.png");
  const makeRefPng = (r: number, g: number, b: number): Buffer => {
    const png = new PNG({ width: 160, height: 120 });
    for (let i = 0; i < 160 * 120 * 4; i += 4) {
      png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = 255;
    }
    return PNG.sync.write(png);
  };
  await writeFile(ref1Path, makeRefPng(40, 80, 180));
  await writeFile(ref2Path, makeRefPng(50, 90, 170));

  const created = await call("scene_create", {
    prompt: "实现如图所示的场景",
    references: [
      { local_path: ref1Path, attachmentNumber: 1, label: "Primary diagonal slope & castle" },
      { local_path: ref2Path, attachmentNumber: 2, label: "Side concept view" },
    ],
  });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const sceneInit = await poll(created.structuredContent!.id as string);
  const sceneId = sceneInit.id as string;

  const runsDir = join(root, ".canova/runs", sceneId, "artifacts");
  await mkdir(runsDir, { recursive: true });
  const castleGlb = join(runsDir, "castle_hero.glb");
  const treeGlb = join(runsDir, "tree_proto.glb");
  await writeFile(castleGlb, await readFile(srcCastleGlb));
  await writeFile(treeGlb, await readFile(srcTreeGlb));

  const planRes = await call("scene_plan", {
    sceneId,
    summary: "Diagonal slope terrain, hero castle GLB, and Collection Instance conifer prototype scatter",
    criteria: [{ id: "meadow_fid", description: "Slope silhouette, castle, and scattered trees match references", severity: "blocker" }],
    steps: ["Import castle & tree prototype GLBs, sculpt diagonal slope in geometry, refine camera in composition"],
    visualThreshold: 80,
    referenceConsistency: "primary_anchored",
    referenceAnchors: [
      { id: "slope_anc", description: "Diagonal meadow slope", targetBox: [0.0, 0.25, 1.0, 1.0] },
      { id: "castle_anc", description: "Castle on upper ridge", targetBox: [0.35, 0.20, 0.65, 0.60] },
    ],
    referenceChecks: [
      {
        id: "terrain_slope_sil",
        kind: "silhouette",
        reference: "reference",
        nodeId: "terrain",
        targetPolygon: [[0.0, 0.25], [1.0, 0.75], [1.0, 1.0], [0.0, 1.0]],
        tolerance: 0.22,
      },
      {
        id: "castle_spire_pt",
        kind: "point",
        reference: "reference",
        nodeId: "castle",
        landmarkId: "castle_spire",
        target: [0.50, 0.30],
        tolerance: 0.08,
      },
      {
        id: "castle_side_box",
        kind: "box",
        reference: "reference-2",
        nodeId: "castle",
        targetBox: [0.35, 0.25, 0.65, 0.65],
        tolerance: 0.08, // raw 0.08 < 0.10 error, scaled to 0.12 under primary_anchored so 0.10 <= 0.12 passes!
      },
    ],
    graph: [
      { id: "terrain", label: "Meadow Slope", kind: "object", parentId: null, blenderObjectNames: ["Meadow_Terrain"], description: "Continuous hillside", sceneRole: "terrain" },
      { id: "castle", label: "Hero Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle_Root"], description: "Hero castle", sceneRole: "subject" },
      { id: "trees", label: "Conifer Scatter", kind: "object", parentId: null, blenderObjectNames: ["Tree_Inst_0", "Tree_Inst_1"], description: "Scattered conifer prototypes", sceneRole: "scatter_layer" },
    ],
    assets: [
      { nodeId: "terrain", kind: "structure", reason: "Continuous hillside terrain mesh" },
      { nodeId: "castle", kind: "object", reason: "Hero castle GLB" },
      { nodeId: "trees", kind: "prototype", reason: "Repeated conifer tree prototype GLB" },
    ],
    workflow: {
      stages: [
        { name: "geometry", criterionIds: ["meadow_fid"], budget: 3 },
        { name: "composition", criterionIds: ["meadow_fid"], budget: 3 },
        { name: "final", criterionIds: ["meadow_fid"], budget: 2 },
      ],
    },
  });
  assert.equal(planRes.isError, undefined, JSON.stringify(planRes.content));

  const planRev = await call("scene_plan_review", {
    sceneId,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [
      { reference: "reference", observation: "Diagonal slope from y=0.25 left to y=0.75 right" },
      { reference: "reference-2", observation: "Side view of castle" },
    ],
  });
  assert.equal(planRev.isError, undefined, JSON.stringify(planRev.content));

  const castleStratRes = await call("scene_asset_strategy", {
    sceneId,
    nodeId: "castle",
    providers: ["local-fixture"],
    provider: "local-fixture",
    taskId: "task_castle_v3",
    artifactPath: castleGlb,
    evidence: "Castle fixture GLB",
  });
  assert.equal(castleStratRes.isError, undefined, JSON.stringify(castleStratRes.content));
  const treeStratRes = await call("scene_asset_strategy", {
    sceneId,
    nodeId: "trees",
    providers: ["local-fixture"],
    provider: "local-fixture",
    taskId: "task_tree_v3",
    artifactPath: treeGlb,
    evidence: "Tree prototype fixture GLB",
  });
  assert.equal(treeStratRes.isError, undefined, JSON.stringify(treeStratRes.content));

  const afterStrat = await poll(sceneId);
  const castleSha = afterStrat.assetStrategies.find((s: any) => s.nodeId === "castle").sha256 as string;
  const treeSha = afterStrat.assetStrategies.find((s: any) => s.nodeId === "trees").sha256 as string;

  // 1. Test Provider GLB Mesh Purity Guard: stuffing an extra bmesh cone under castle MUST fail!
  await call("scene_edit", {
    sceneId,
    code: `
import math, bpy
scene = bpy.context.scene
scene.render.resolution_x = 160
scene.render.resolution_y = 120
for obj in list(bpy.data.objects):
    bpy.data.objects.remove(obj, do_unlink=True)

bpy.ops.import_scene.gltf(filepath=${JSON.stringify(castleGlb)})
castle_objs = [o for o in scene.objects if o.type == "MESH"]
castle_mesh = castle_objs[0]
castle_mesh.name = "Castle_Root"
castle_mesh["scene_node_id"] = "castle"
castle_mesh["provider_task_id"] = "task_castle_v3"
castle_mesh["provider_asset_sha256"] = ${JSON.stringify(castleSha)}

# Illegally stuff a procedural cone onto the same provider-backed castle node!
bpy.ops.mesh.primitive_cone_add(radius1=0.4, depth=1.0, location=(0, 0, 1.5))
patch = bpy.context.active_object
patch.parent = castle_mesh
patch["scene_node_id"] = "castle"
patch["provider_task_id"] = "task_castle_v3"
patch["provider_asset_sha256"] = ${JSON.stringify(castleSha)}

# Prototype collection for trees
proto_col = bpy.data.collections.new("Tree_Proto_Col")
before_set = set(bpy.data.objects)
bpy.ops.import_scene.gltf(filepath=${JSON.stringify(treeGlb)})
imported_tree = [o for o in set(bpy.data.objects) - before_set]
for o in imported_tree:
    for c in list(o.users_collection):
        c.objects.unlink(o)
    proto_col.objects.link(o)
    o["scene_node_id"] = "trees"
    o["provider_task_id"] = "task_tree_v3"
    o["provider_asset_sha256"] = ${JSON.stringify(treeSha)}
inst = bpy.data.objects.new("Tree_Inst_0", None)
inst.instance_type = "COLLECTION"
inst.instance_collection = proto_col
inst["scene_node_id"] = "trees"
scene.collection.objects.link(inst)

for idx in (1, 2):
    cd = bpy.data.cameras.new(f"Reference Camera {idx}")
    cam = bpy.data.objects.new(cd.name, cd)
    cam.location = (0, -10, 2)
    cam.rotation_euler = (math.pi / 2, 0, 0)
    scene.collection.objects.link(cam)
scene.camera = bpy.data.objects["Reference Camera 1"]
`,
  });
  const purityFailed = await poll(sceneId, "failed");
  assert.match(purityFailed.job.error, /Provider asset purity violation on castle/);
  assert.equal(purityFailed.iteration, 0, "Purity violation must roll back without advancing iteration");

  // 2. Build pure castle + prototype Collection Instance trees, but FLAT low terrain in geometry -> coarse silhouette IoU must block geometry exit!
  const buildSceneCode = (diagonalSlope: boolean) => `
import math, bpy, bmesh
scene = bpy.context.scene
scene.render.resolution_x = 160
scene.render.resolution_y = 120
scene.cycles.samples = 4
for obj in list(bpy.data.objects):
    bpy.data.objects.remove(obj, do_unlink=True)
for col in list(bpy.data.collections):
    bpy.data.collections.remove(col)

# Ortho Reference Camera 1 & 2 for exact deterministic normalized projection:
# Ortho width = 10.0 (X in [-5, 5]), height = 7.5 (Z in [-3.75, 3.75]) looking along +Y from Y = -10
cam1_data = bpy.data.cameras.new("Reference Camera 1")
cam1_data.type = "ORTHO"
cam1_data.ortho_scale = 10.0
cam1 = bpy.data.objects.new("Reference Camera 1", cam1_data)
cam1.location = (0.0, -10.0, 0.0)
cam1.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
scene.collection.objects.link(cam1)

cam2_data = bpy.data.cameras.new("Reference Camera 2")
cam2_data.type = "ORTHO"
cam2_data.ortho_scale = 10.0
cam2 = bpy.data.objects.new("Reference Camera 2", cam2_data)
cam2.location = (10.0, 0.0, 0.0)
cam2.rotation_euler = (math.pi / 2.0, 0.0, math.pi / 2.0)
scene.collection.objects.link(cam2)
scene.camera = cam1

# Terrain quad at Y = 2.0 (behind castle at Y = 0.0):
# Normalized screen y=0 -> Z=+3.75, y=1 -> Z=-3.75; y=0.25 -> Z=+1.875, y=0.75 -> Z=-1.875, y=0.90 -> Z=-3.0
tm = bpy.data.meshes.new("Meadow_Terrain_Mesh")
bm = bmesh.new()
z_left = 1.875 if ${diagonalSlope ? "True" : "False"} else -2.8
z_right = -1.875 if ${diagonalSlope ? "True" : "False"} else -2.8
v0 = bm.verts.new((-5.0, 2.0, -3.75))
v1 = bm.verts.new((5.0, 2.0, -3.75))
v2 = bm.verts.new((5.0, 2.0, z_right))
v3 = bm.verts.new((-5.0, 2.0, z_left))
bm.faces.new((v0, v1, v2, v3))
bm.to_mesh(tm)
bm.free()
terrain_obj = bpy.data.objects.new("Meadow_Terrain", tm)
terrain_obj["scene_node_id"] = "terrain"
tmat = bpy.data.materials.new("MeadowGreen")
tmat.use_nodes = True
tbsdf = tmat.node_tree.nodes.get("Principled BSDF")
if tbsdf:
    tbsdf.inputs["Base Color"].default_value = (0.28, 0.72, 0.22, 1.0)
tmat.diffuse_color = (0.28, 0.72, 0.22, 1.0)
tm.materials.append(tmat)
scene.collection.objects.link(terrain_obj)

# Import Hero Castle GLB at X=0, Y=0, Z in [-0.375, 2.25] -> screen box [0.35, 0.20, 0.65, 0.55]
before_c = set(bpy.data.objects)
bpy.ops.import_scene.gltf(filepath=${JSON.stringify(castleGlb)})
new_c = list(set(bpy.data.objects) - before_c)
c_meshes = [o for o in new_c if o.type == "MESH"]
castle_obj = c_meshes[0]
for o in new_c:
    if o != castle_obj:
        if castle_obj.parent == o:
            castle_obj.parent = None
        bpy.data.objects.remove(o, do_unlink=True)
castle_obj.name = "Castle_Root"
castle_obj.location = (0.0, 0.0, 0.9375)
castle_obj.rotation_mode = "XYZ"
castle_obj.rotation_euler = (0.0, 0.0, 0.0)
castle_obj.scale = (3.0, 3.0, 2.625)
castle_obj["scene_node_id"] = "castle"
castle_obj["provider_task_id"] = "task_castle_v3"
castle_obj["provider_asset_sha256"] = ${JSON.stringify(castleSha)}

# Parented landmark Empty at normalized [0.50, 0.30] -> world (0.0, -1.5, 1.5) = local (0.0, -0.5, 0.214286)
spire = bpy.data.objects.new("Landmark_Spire", None)
scene.collection.objects.link(spire)
spire.parent = castle_obj
spire.location = (0.0, -0.5, (1.5 - 0.9375) / 2.625)
spire["scene_node_id"] = "castle"
spire["scene_landmark_id"] = "castle_spire"

# Prototype Collection Instance scatter for trees
proto_col = bpy.data.collections.new("Conifer_Proto")
before_t = set(bpy.data.objects)
bpy.ops.import_scene.gltf(filepath=${JSON.stringify(treeGlb)})
new_t = list(set(bpy.data.objects) - before_t)
for o in new_t:
    for c in list(o.users_collection):
        c.objects.unlink(o)
    proto_col.objects.link(o)
    o["scene_node_id"] = "trees"
    o["provider_task_id"] = "task_tree_v3"
    o["provider_asset_sha256"] = ${JSON.stringify(treeSha)}

for idx, xpos in enumerate((-3.8, 3.8)):
    inst = bpy.data.objects.new(f"Tree_Inst_{idx}", None)
    inst.instance_type = "COLLECTION"
    inst.instance_collection = proto_col
    inst.location = (xpos, -0.5, -2.5)
    inst["scene_node_id"] = "trees"
    scene.collection.objects.link(inst)
`;

  await call("scene_edit", { sceneId, code: buildSceneCode(false) });
  const geomFlat = await poll(sceneId);
  const flatMeas = geomFlat.inspection.summary.referenceMeasurements as any[];
  const flatSil = flatMeas.find((m) => m.id === "terrain_slope_sil")!;
  assert.ok(flatSil.iou < 0.30, `Flat strip IoU (${flatSil.iou}) must be low against diagonal slope polygon`);
  assert.equal(flatSil.status, "failed");

  // Verify full-color textured 45% alignment overlay in geometry (NOT grayscale BW!)
  const alignRes = await call("scene_get", { sceneId, images: "alignment", referenceName: "reference" });
  assert.equal(alignRes.isError, undefined, JSON.stringify(alignRes.content));
  const alignText = alignRes.content.find((c) => c.type === "text" && c.text.includes("textured render"));
  assert.ok(alignText, "Alignment overlay in geometry must use the full-color textured render");
  const alignImg = alignRes.content.find((c): c is Extract<typeof c, { type: "image" }> => c.type === "image")!;
  const alignPng = PNG.sync.read(Buffer.from(alignImg.data, "base64"));
  // Sample center of sandstone castle at (col=80, row=48): castle has warm orange (R > B), ref has blue (B > R), textured render preserves distinct R vs G!
  const cIdx = (48 * alignPng.width + 80) * 4;
  assert.notEqual(alignPng.data[cIdx], alignPng.data[cIdx + 1], "Textured alignment overlay must preserve RGB material colors");

  // Submitting geometry review with flat slope MUST block exit from geometry!
  await call("scene_review", {
    sceneId,
    iteration: 1,
    inspectionId: geomFlat.inspection.id,
    criteria: [{ id: "meadow_fid", passed: true, evidence: "Initial blockout" }],
    referenceEvidence: [
      { reference: "reference", observation: "Slope too flat", matches: true },
      { reference: "reference-2", observation: "Side castle visible", matches: true },
    ],
    observations: [{
      criterionId: "meadow_fid", nodeId: "terrain", referenceView: "reference",
      target: "Diagonal slope", actual: "Flat low strip", evidence: "Alignment overlay", sceneEvidence: `IoU=${flatSil.iou}`,
    }],
    visualScore: 85,
    regressions: [],
    repairable: true,
    nextAction: "Sculpt terrain into diagonal left-to-right slope while in geometry",
  });
  const geomBlocked = await poll(sceneId);
  assert.equal(geomBlocked.stage, "awaiting_review", "Coarse silhouette mismatch must block geometry exit");
  assert.ok(geomBlocked.remainingGaps.includes("reference_check:terrain_slope_sil"));

  await call("scene_review_decision", {
    sceneId,
    approved: false,
    reviewId: geomBlocked.workflowState.pendingDecision.reviewId,
    feedback: "Fix diagonal terrain slope in geometry",
  });

  // 3. Rebuild diagonal slope in geometry -> silhouette IoU passes and advances to composition!
  await call("scene_edit", { sceneId, code: buildSceneCode(true) });
  const geomDiag = await poll(sceneId);
  const diagMeas = geomDiag.inspection.summary.referenceMeasurements as any[];
  // Note: castle sits in front of part of the slope at x in [-1.5, 1.5], y in [0.20, 0.55], so visible terrain silhouette IoU is ~0.88!
  const diagSil = diagMeas.find((m) => m.id === "terrain_slope_sil")!;
  assert.ok(diagSil.iou >= 0.78, `Diagonal slope IoU (${diagSil.iou}) must pass silhouette tolerance`);
  assert.equal(diagSil.status, "passed");
  assert.equal(diagMeas.find((m) => m.id === "castle_spire_pt")!.status, "passed");
  assert.equal(diagMeas.find((m) => m.id === "castle_side_box")!.status, "passed");

  await call("scene_review", {
    sceneId,
    iteration: 2,
    inspectionId: geomDiag.inspection.id,
    criteria: [{ id: "meadow_fid", passed: true, evidence: "Diagonal slope and castle silhouette aligned" }],
    referenceEvidence: [
      { reference: "reference", observation: "Diagonal slope aligned", matches: true },
      { reference: "reference-2", observation: "Side castle aligned", matches: true },
    ],
    observations: [{
      criterionId: "meadow_fid", nodeId: "terrain", referenceView: "reference",
      target: "Diagonal slope", actual: "Aligned", evidence: "Alignment overlay", sceneEvidence: `IoU=${diagSil.iou}`,
    }],
    visualScore: 90,
    regressions: [],
    repairable: false,
    nextAction: "Advance to composition",
  });
  const inComp = await poll(sceneId);
  assert.equal(inComp.workflowState.phase, "composition", "Passing geometry review must advance to composition");

  // 4. In composition, attempting to grid-search / shift Landmark_Spire Empty inside Castle bounds MUST fail and roll back!
  await call("scene_edit", {
    sceneId,
    code: `
import bpy
bpy.data.objects["Landmark_Spire"].location.x += 0.25
`,
  });
  const emptyTamperFailed = await poll(sceneId, "failed");
  assert.match(emptyTamperFailed.job.error, /Stage scope violation: composition changed frozen landmark Empty matrix_local/);
  assert.equal(emptyTamperFailed.iteration, 2, "Landmark matrix_local tamper must roll back without advancing iteration");

  return {
    sceneId,
    flatSlopeIou: flatSil.iou,
    diagonalSlopeIou: diagSil.iou,
    purityGuardVerified: true,
    texturedOverlayVerified: true,
    landmarkMatrixLocalFreezeVerified: true,
  };
}

