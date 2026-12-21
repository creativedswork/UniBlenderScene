import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PNG } from "pngjs";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BlenderClient } from "../src/service/blender.js";

/**
 * End-to-end Blender 5.x + real Depth Anything V2 Small ONNX verification:
 * 1. Renders a structured 3D reference scene in Blender (sloping ground + midground tower + near pillars + sky).
 * 2. Reconstructs it with an intentionally broken composition (camera/tower pushed way closer & tilted sky) ->
 *    verifies real depth_capture.py + real Depth Anything V2 ONNX detect severe_mismatch, return images=depth_diff PNG,
 *    and automatically reject premature acceptance so the stage loops back to edit.
 * 3. Restores the true 3D composition -> verifies depth aligns and composition reaches awaiting_review confirmation.
 */
export async function testCompositionDepthPipeline(
  call: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>,
  poll: (id: string, expectStatus?: "done" | "failed") => Promise<any>,
  blender: BlenderClient,
  root: string,
): Promise<Record<string, unknown>> {
  const dir = join(root, "composition-depth-e2e");
  await mkdir(dir, { recursive: true });
  const refPath = join(dir, "ref-landscape.png");

  const sceneBuilder = (mode: "reference" | "misaligned" | "aligned") => `
import math, bpy
from mathutils import Vector

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'BLENDER_WORKBENCH'
scene.display.shading.light = 'STUDIO'
scene.display.shading.color_type = 'MATERIAL'
scene.display.shading.background_type = 'VIEWPORT'
scene.display.shading.background_color = (0.55, 0.72, 0.90)
scene.display.shading.show_shadows = True
scene.display.shading.show_cavity = True
scene.render.resolution_x = 320
scene.render.resolution_y = 240
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'

def make_mat(name, rgba):
    m = bpy.data.materials.new(name)
    m.diffuse_color = rgba
    return m

# Ground slope rising gently into midground
bpy.ops.mesh.primitive_grid_add(x_subdivisions=24, y_subdivisions=24, size=60.0, location=(0.0, 22.0, 0.0))
ground = bpy.context.active_object
ground.name = 'Ground_Slope'
ground['scene_node_id'] = 'terrain_ground'
ground['scene_role'] = 'terrain'
for v in ground.data.vertices:
    # Gentle valley with foreground hills on left/right and raised bluff in center-back
    y = v.co.y + 22.0
    x = v.co.x
    z = 0.08 * max(0.0, y - 5.0) + 0.012 * (x * x) * (0.25 if y < 14.0 else 0.08)
    v.co.z = z
ground.data.update()
for p in ground.data.polygons:
    p.use_smooth = True
ground.data.materials.append(make_mat('GroundMat', (0.24, 0.48, 0.22, 1.0)))

# Midground tower (with Bevel modifier and multi-part parapet ring to satisfy procedural_architecture detail guard)
tower_y = 24.0 if ${JSON.stringify(mode)} != 'misaligned' else 4.2
tower_z = 5.5 if ${JSON.stringify(mode)} != 'misaligned' else 2.2
bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=3.2, depth=10.0, location=(0.0, tower_y, tower_z))
tower = bpy.context.active_object
tower.name = 'Hero_Tower'
tower['scene_node_id'] = 'hero_tower'
tower['scene_role'] = 'architecture'
bevel = tower.modifiers.new('TowerBevel', 'BEVEL')
bevel.width = 0.08
bevel.segments = 2
tower.data.materials.append(make_mat('StoneMat', (0.62, 0.58, 0.52, 1.0)))

bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=3.55, depth=1.2, location=(0.0, 0.0, 0.0))
parapet = bpy.context.active_object
parapet.name = 'Hero_Tower_Parapet'
parapet.parent = tower
parapet.location = (0.0, 0.0, 4.8)
parapet['scene_node_id'] = 'hero_tower'
parapet['scene_role'] = 'architecture'
parapet.data.materials.append(make_mat('ParapetMat', (0.56, 0.52, 0.46, 1.0)))

bpy.ops.mesh.primitive_cone_add(vertices=16, radius1=3.8, depth=4.5, location=(0.0, 0.0, 0.0))
roof = bpy.context.active_object
roof.name = 'Hero_Tower_Roof'
roof.parent = tower
roof.location = (0.0, 0.0, 7.2)
roof['scene_node_id'] = 'hero_tower_roof'
roof['scene_role'] = 'architecture'
roof.data.materials.append(make_mat('RoofMat', (0.45, 0.22, 0.18, 1.0)))

# Foreground left & right framing boulders
for name, loc in [('FG_Rock_L', (-3.2, 6.2, 0.9)), ('FG_Rock_R', (3.3, 6.6, 0.85))]:
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2, radius=1.25, location=loc)
    rock = bpy.context.active_object
    rock.name = name
    rock.scale = (1.3, 1.0, 0.8)
    rock['scene_node_id'] = 'terrain_ground'
    rock['scene_role'] = 'terrain'
    rock.data.materials.append(make_mat(name + '_Mat', (0.35, 0.34, 0.32, 1.0)))

cam_data = bpy.data.cameras.new('Reference Camera 1')
cam_data.lens = 35.0 if ${JSON.stringify(mode)} != 'misaligned' else 24.0
cam = bpy.data.objects.new('Reference Camera 1', cam_data)
scene.collection.objects.link(cam)
if ${JSON.stringify(mode)} == 'misaligned':
    # Aim slightly high and push tower far too close so depth ordering and skyline diverge sharply while both tower and ground stay visible
    cam.location = (0.0, 0.5, 3.6)
    target = Vector((0.0, 16.0, 7.2))
else:
    cam.location = (0.0, 0.0, 3.2)
    target = Vector((0.0, 24.0, 5.2))
cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()
scene.camera = cam
`;

  // 1. Render ground-truth reference PNG from real Blender scene
  await blender.execute(`
${sceneBuilder("reference")}
scene.render.filepath = ${JSON.stringify(refPath)}
bpy.ops.render.render(write_still=True)
result = {"ok": True}
`);

  const created = await call("scene_create", {
    prompt: "Reconstruct this hilltop tower and foreground boulder landscape matching the reference.",
    reference: { local_path: refPath, label: "Primary landscape view" },
  });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const sceneId = created.structuredContent!.id as string;
  await poll(sceneId);

  const planRes = await call("scene_plan", {
    sceneId,
    summary: "Sloping foreground terrain with framing boulders and a midground stone tower",
    referenceMode: "reconstruction",
    visualThreshold: 80,
    criteria: [
      { id: "depth_comp", description: "Global composition and 3D depth match reference", severity: "blocker", scope: "global" },
      { id: "depth_final", description: "Final delivery matches reference", severity: "blocker", scope: "global" },
    ],
    steps: ["Refine composition depth and framing", "Deliver"],
    graph: [
      { id: "hero_tower", label: "Stone Tower", kind: "object", parentId: null, blenderObjectNames: ["Hero_Tower"], description: "Midground cylindrical stone tower", sceneRole: "architecture" },
      { id: "hero_tower_roof", label: "Tower Roof", kind: "part", parentId: "hero_tower", blenderObjectNames: ["Hero_Tower_Roof"], description: "Conical tower roof", sceneRole: "architecture" },
      { id: "terrain_ground", label: "Sloping Ground", kind: "object", parentId: null, blenderObjectNames: ["Ground_Slope", "FG_Rock_L", "FG_Rock_R"], description: "Sloping ground and boulders", sceneRole: "terrain" },
    ],
    assets: [
      { nodeId: "hero_tower", kind: "procedural_architecture", reason: "Tower cylinder" },
      { nodeId: "hero_tower_roof", kind: "structure", reason: "Tower roof sub-part" },
      { nodeId: "terrain_ground", kind: "structure", reason: "Continuous terrain" },
    ],
    referenceInventory: [
      {
        reference: "reference",
        elements: [
          { id: "el_tower", label: "Tower", layer: "midground", targetBox: [0.36, 0.14, 0.64, 0.62], visualTraits: "Cylindrical tower with conical roof", nodeId: "hero_tower" },
          { id: "el_ground", label: "Ground", layer: "foreground", targetBox: [0.0, 0.45, 1.0, 1.0], visualTraits: "Sloping valley ground with flanking boulders", nodeId: "terrain_ground" },
        ],
      },
    ],
    referenceAnchors: [
      { id: "anc_tower", description: "Tower", targetBox: [0.36, 0.14, 0.64, 0.62] },
      { id: "anc_ground", description: "Ground", targetBox: [0.0, 0.45, 1.0, 1.0] },
    ],
    referenceChecks: [
      { id: "chk_tower", kind: "silhouette", reference: "reference", nodeId: "hero_tower", tolerance: 0.95, targetPolygon: [[0.36, 0.14], [0.64, 0.14], [0.64, 0.62], [0.36, 0.62]] },
      { id: "chk_ground", kind: "silhouette", reference: "reference", nodeId: "terrain_ground", tolerance: 0.95, targetPolygon: [[0.0, 0.45], [1.0, 0.45], [1.0, 1.0], [0.0, 1.0]] },
    ],
    workflow: {
      stages: [
        { name: "geometry", criterionIds: ["depth_comp"], budget: 1 },
        { name: "composition", criterionIds: ["depth_comp"], budget: 2 },
        { name: "final", criterionIds: ["depth_final"], budget: 1 },
      ],
      compositionApproval: true,
    },
  });
  assert.equal(planRes.isError, undefined, JSON.stringify(planRes.content));
  await call("scene_get", { sceneId, images: "plan_overlay" });
  const planRev = await call("scene_plan_review", {
    sceneId,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [{ reference: "reference", observation: "Landscape layout verified" }],
  });
  assert.equal(planRev.isError, undefined, JSON.stringify(planRev.content));

  // 1b. Geometry stage: build meshes with recognizable forms, then advance to composition
  await call("scene_edit", { sceneId, code: sceneBuilder("reference") });
  const g1 = await poll(sceneId);
  assert.equal(g1.stage, "review");
  await call("scene_get", { sceneId, images: "local_crops" });
  const gRev = await call("scene_review", {
    sceneId,
    iteration: 1,
    inspectionId: g1.inspection.id,
    visualScore: 84,
    regressions: [],
    repairable: false,
    nextAction: "Advance to composition for camera and depth refinement",
    criteria: [{ id: "depth_comp", passed: true, evidence: "Meshes built" }],
    observations: [{ criterionId: "depth_comp", nodeId: "hero_tower", referenceView: "reference", target: "Tower", actual: "Built", evidence: "local_crops", sceneEvidence: "Hero_Tower" }],
    referenceEvidence: [{ reference: "reference", observation: "Geometry built", matches: true }],
    nodeChecklist: [
      { nodeId: "hero_tower", passed: true, evidence: "Built" },
      { nodeId: "hero_tower_roof", passed: true, evidence: "Built" },
      { nodeId: "terrain_ground", passed: true, evidence: "Built" },
    ],
  });
  assert.equal(gRev.isError, undefined, JSON.stringify(gRev.content));
  assert.equal((gRev.structuredContent as Record<string, any>).workflowState?.phase, "composition");

  // 2. Composition Iteration 2: break 3D depth framing (camera too high/tilted + tower pushed close) -> real Depth Anything V2 severe_mismatch!
  await call("scene_edit", {
    sceneId,
    code: `
import bpy
from mathutils import Vector

tower = bpy.data.objects['Hero_Tower']
tower.location = (0.0, 7.5, 4.2)
tower.scale = (0.55, 0.55, 0.55)
cam = bpy.data.objects['Reference Camera 1']
cam.data.lens = 22.0
cam.location = (0.0, 0.0, 5.5)
target = Vector((0.0, 20.0, 12.5))
cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()
`,
  });
  const s1 = await poll(sceneId);
  assert.equal(s1.stage, "review");
  const depth1 = s1.inspection?.summary?.compositionDepthMetrics?.[0];
  assert.ok(depth1, `Expected real compositionDepthMetrics, got notice=${s1.inspection?.summary?.compositionDepthNotice}`);
  assert.equal(depth1.isStructuredDepth, true);
  assert.equal(depth1.severity, "severe_mismatch", `Broken camera/tower must trigger severe_mismatch, got ${JSON.stringify(depth1)}`);

  const diffRes1 = await call("scene_get", { sceneId, images: "depth_diff" });
  assert.equal(diffRes1.isError, undefined, JSON.stringify(diffRes1.content));
  const diffImg1 = diffRes1.content.find((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image");
  assert.ok(diffImg1, "images=depth_diff must return a 3-panel heatmap PNG");
  const parsedDiff1 = PNG.sync.read(Buffer.from(diffImg1.data, "base64"));
  assert.ok(parsedDiff1.width > parsedDiff1.height * 2, "3-panel heatmap should be wide");
  await writeFile(join(dir, "depth-diff-iter1.png"), Buffer.from(diffImg1.data, "base64"));

  await call("scene_get", { sceneId, images: "alignment" });
  const rev1 = await call("scene_review", {
    sceneId,
    iteration: 2,
    inspectionId: s1.inspection.id,
    visualScore: 90,
    regressions: [],
    repairable: true,
    nextAction: "Restore camera framing and tower distance",
    criteria: [{ id: "depth_comp", passed: true, evidence: "Optimistic review" }],
    observations: [{ criterionId: "depth_comp", nodeId: "hero_tower", referenceView: "reference", target: "Tower", actual: "Too close", evidence: "depth_diff", sceneEvidence: "Hero_Tower" }],
    referenceEvidence: [{ reference: "reference", observation: "Checked", matches: true }],
    referenceAlignment: [
      { id: "anc_tower", renderBox: [0.36, 0.14, 0.64, 0.62], evidence: "Checked" },
      { id: "anc_ground", renderBox: [0.0, 0.45, 1.0, 1.0], evidence: "Checked" },
    ],
    nodeChecklist: [
      { nodeId: "hero_tower", passed: true, evidence: "Built" },
      { nodeId: "hero_tower_roof", passed: true, evidence: "Built" },
      { nodeId: "terrain_ground", passed: true, evidence: "Built" },
    ],
  });
  assert.equal(rev1.isError, undefined, JSON.stringify(rev1.content));
  const afterRev1 = rev1.structuredContent as Record<string, any>;
  assert.equal(afterRev1.stage, "edit", "Real Depth Anything V2 severe_mismatch must auto-loop back to edit");
  assert.ok(afterRev1.remainingGaps?.includes("composition_depth:reference"), JSON.stringify(afterRev1.remainingGaps));

  // 3. Composition Iteration 3: adjust camera + tower placement (respecting composition mesh freeze) -> depth aligns!
  await call("scene_edit", {
    sceneId,
    code: `
import bpy
from mathutils import Vector

scene = bpy.context.scene
tower = bpy.data.objects['Hero_Tower']
tower.location = (0.0, 24.0, 5.5)
tower.scale = (1.0, 1.0, 1.0)
cam = bpy.data.objects['Reference Camera 1']
cam.data.lens = 35.0
cam.location = (0.0, 0.0, 3.2)
target = Vector((0.0, 24.0, 5.2))
cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()
`,
  });
  const s2 = await poll(sceneId);
  assert.equal(s2.stage, "review");
  const depth2 = s2.inspection?.summary?.compositionDepthMetrics?.[0];
  assert.ok(depth2, "Expected real compositionDepthMetrics on iteration 3");
  assert.notEqual(depth2.severity, "severe_mismatch", `Aligned scene should not be severe_mismatch: ${JSON.stringify(depth2)}`);
  assert.ok(depth2.spearmanRho >= 0.72, `Expected strong Spearman >= 0.72 on real aligned Blender scene, got ${depth2.spearmanRho}`);

  const diffRes2 = await call("scene_get", { sceneId, images: "depth_diff" });
  const diffImg2 = diffRes2.content.find((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image");
  if (diffImg2) await writeFile(join(dir, "depth-diff-iter2.png"), Buffer.from(diffImg2.data, "base64"));

  await call("scene_get", { sceneId, images: "alignment" });
  const rev2 = await call("scene_review", {
    sceneId,
    iteration: 3,
    inspectionId: s2.inspection.id,
    visualScore: 92,
    regressions: [],
    repairable: false,
    nextAction: "Present composition for user confirmation",
    criteria: [{ id: "depth_comp", passed: true, evidence: "3D depth and framing match reference" }],
    observations: [{ criterionId: "depth_comp", nodeId: "hero_tower", referenceView: "reference", target: "Tower", actual: "Aligned", evidence: "depth_diff", sceneEvidence: "Hero_Tower" }],
    referenceEvidence: [{ reference: "reference", observation: "Matches depth and layout", matches: true }],
    referenceAlignment: [
      { id: "anc_tower", renderBox: [0.36, 0.14, 0.64, 0.62], evidence: "Aligned" },
      { id: "anc_ground", renderBox: [0.0, 0.45, 1.0, 1.0], evidence: "Aligned" },
    ],
    nodeChecklist: [
      { nodeId: "hero_tower", passed: true, evidence: "Aligned" },
      { nodeId: "hero_tower_roof", passed: true, evidence: "Aligned" },
      { nodeId: "terrain_ground", passed: true, evidence: "Aligned" },
    ],
  });
  assert.equal(rev2.isError, undefined, JSON.stringify(rev2.content));
  const afterRev2 = rev2.structuredContent as Record<string, any>;
  assert.equal(afterRev2.stage, "awaiting_review", "Aligned composition should reach user confirmation");
  assert.equal(afterRev2.workflowState?.presentation?.purpose, "confirmation");

  return {
    sceneId,
    estimator: depth2.estimator,
    iter1Severity: depth1.severity,
    iter1Spearman: depth1.spearmanRho,
    iter1Mae: depth1.mae,
    iter2Severity: depth2.severity,
    iter2Spearman: depth2.spearmanRho,
    iter2Mae: depth2.mae,
  };
}
