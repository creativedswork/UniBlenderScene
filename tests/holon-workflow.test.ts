import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { writeGraphExport } from "../src/service/graph-export.js";
import { SceneStore, type Plan, type Scene } from "../src/service/store.js";
import type { HolonBoundsCheck, HolonPortCheck } from "../src/service/workflow-guards.js";

class MockHolonBlender {
  holonBoundsCheck?: HolonBoundsCheck;
  holonPortChecks?: HolonPortCheck[];
  tamperError = false;

  async execute(code: string): Promise<Record<string, unknown>> {
    if (this.tamperError && code.includes("Substrate_Reference_Patch was modified")) {
      throw new Error("Substrate_Reference_Patch was modified or tampered with; keep the extracted ground patch read-only.");
    }
    if (code.includes('result = {"reviewViews": 5}')) {
      for (const match of code.matchAll(/"([^"\n]+review-(?:main|front|side|top|perspective)\.png)"/g)) {
        writeFileSync(match[1]!, Buffer.from("gray-view"));
      }
      return { reviewViews: 5 };
    }
    for (const line of code.split("\n")) {
      const save = line.match(/save_as_mainfile\(filepath=(".*")\)/);
      if (save) writeFileSync(JSON.parse(save[1]!), Buffer.from("blend-data"));
      const render = line.match(/render\.filepath = (".*")/);
      if (render) writeFileSync(JSON.parse(render[1]!), Buffer.from("render-png"));
    }
    return {
      objects: [{ name: "Substrate_Reference_Patch", type: "MESH", location: [0, 0, 0], dimensions: [38, 68, 4] }],
      objectCount: 1,
      objectsTruncated: false,
      nodeBounds: {},
      camera: "Holon_Main_Camera",
      ...(this.holonBoundsCheck ? { holonBoundsCheck: this.holonBoundsCheck } : {}),
      ...(this.holonPortChecks ? { holonPortChecks: this.holonPortChecks } : {}),
    };
  }
}

function makeTestPng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (width * y + x) * 4;
      png.data[idx] = x % 256;
      png.data[idx + 1] = y % 256;
      png.data[idx + 2] = 128;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function approveGraph(store: SceneStore, scene: Scene) {
  store.reviewGraph(scene.id, {
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({
      id: id as "coverage" | "hierarchy" | "spatial" | "stage_checklists",
      passed: true,
      evidence: "Verified holon graph",
    })),
    referenceEvidence: store.referenceImages(scene).map((ref) => ({
      reference: ref.assetName,
      observation: "Checked reference crop",
    })),
  });
}

test("HolonSpec validation enforces group bindings, valid 3D bounds, ports, and crop boxes", async () => {
  const root = mkdtempSync(join(tmpdir(), "holon-plan-test-"));
  const prevRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const refPath = join(root, "valley.png");
    writeFileSync(refPath, makeTestPng(120, 80));
    const store = new SceneStore(root, new MockHolonBlender());
    const parent = store.create("Open-world valley", { local_path: refPath, label: "Valley overview" });
    await store.settled();

    const basePlan: Plan = {
      summary: "Valley with village holon",
      criteria: [{ id: "valley", description: "Complete valley", severity: "blocker" }],
      steps: ["Build substrate", "Extract and assemble village"],
      visualThreshold: 80,
      referenceAnchors: [
        { id: "village_box", description: "North village", targetBox: [0.1, 0.2, 0.45, 0.6] },
        { id: "terrain_box", description: "Valley floor", targetBox: [0.0, 0.5, 1.0, 0.95] },
      ],
      graph: [
        { id: "terrain", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Terrain"], description: "Shared heightfield", sceneRole: "terrain" },
        { id: "village_group", label: "North Village", kind: "group", parentId: null, blenderObjectNames: [], description: "Village holon group" },
      ],
      assets: [
        { nodeId: "terrain", kind: "structure", reason: "Procedural terrain" },
        { nodeId: "village_group", kind: "holon", reason: "Delegated to child holon scene" },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["valley"], budget: 3 },
          { name: "composition", criterionIds: ["valley"], budget: 2 },
          { name: "final", criterionIds: ["valley"], budget: 2 },
        ],
      },
    };

    // Reject binding HolonSpec to non-group node
    assert.throws(() => store.plan(parent.id, {
      ...basePlan,
      holons: [{
        holonId: "bad_holon",
        nodeId: "terrain",
        summary: "Invalid non-group target",
        worldBounds: { min: [-10, -10, 0], max: [10, 10, 10] },
        localOrigin: [0, 0, 0],
      }],
    }), /group node/);

    // Reject inverted worldBounds
    assert.throws(() => store.plan(parent.id, {
      ...basePlan,
      holons: [{
        holonId: "bad_bounds",
        nodeId: "village_group",
        summary: "Inverted Z bounds",
        worldBounds: { min: [-10, -10, 15], max: [10, 10, 5] },
        localOrigin: [0, 0, 0],
      }],
    }), /worldBounds/);

    // Reject invalid cropBox reference
    assert.throws(() => store.plan(parent.id, {
      ...basePlan,
      holons: [{
        holonId: "bad_crop",
        nodeId: "village_group",
        summary: "Unknown reference-2",
        worldBounds: { min: [-10, -10, 0], max: [10, 10, 10] },
        localOrigin: [0, 0, 0],
        croppedReferences: [{ sourceReference: "reference-2", cropBox: [0.1, 0.1, 0.5, 0.5], label: "Missing ref" }],
      }],
    }), /unavailable asset/);

    // Valid HolonSpec succeeds
    const planned = store.plan(parent.id, {
      ...basePlan,
      holons: [{
        holonId: "north_village",
        nodeId: "village_group",
        summary: "Cottages and plaza",
        worldBounds: { min: [-30, -20, -2], max: [10, 20, 18] },
        localOrigin: [-10, 0, 0],
        groundMargin: 5,
        ports: [{ id: "east_road", kind: "road", worldPosition: [10, 0, 0], worldDirection: [1, 0, 0], tolerance: 0.5 }],
        croppedReferences: [{ sourceReference: "reference", cropBox: [0.25, 0.25, 0.75, 0.75], label: "Village close-up" }],
      }],
    });
    assert.equal(planned.plan?.holons?.length, 1);
  } finally {
    process.env.LOCAL_REFERENCE_ROOTS = prevRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Substrate extraction, bounds/port gating, autonomous child composition, bubble-up, trajectory, and readySceneIds", async () => {
  const root = mkdtempSync(join(tmpdir(), "holon-flow-test-"));
  const prevRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const refPath = join(root, "overview.png");
    writeFileSync(refPath, makeTestPng(100, 80));
    const mock = new MockHolonBlender();
    const store = new SceneStore(root, mock);

    const parent = store.create("Alpine valley with two villages", { local_path: refPath, label: "Main overview" });
    await store.settled();

    store.plan(parent.id, {
      summary: "Valley with north village and south dock",
      criteria: [{ id: "valley", description: "Valley and villages match overview", severity: "blocker" }],
      steps: ["Build terrain substrate", "Build child holons", "Assemble and light"],
      visualThreshold: 80,
      referenceAnchors: [
        { id: "north", description: "North village", targetBox: [0.1, 0.2, 0.45, 0.55] },
        { id: "south", description: "South dock", targetBox: [0.55, 0.45, 0.9, 0.85] },
      ],
      graph: [
        { id: "terrain", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Terrain"], description: "Heightfield", sceneRole: "terrain" },
        { id: "north_group", label: "North Group", kind: "group", parentId: null, blenderObjectNames: [], description: "North village holon" },
        { id: "south_group", label: "South Group", kind: "group", parentId: null, blenderObjectNames: [], description: "South dock holon" },
      ],
      assets: [
        { nodeId: "terrain", kind: "structure", reason: "Procedural terrain" },
        { nodeId: "north_group", kind: "holon", reason: "Child holon" },
        { nodeId: "south_group", kind: "holon", reason: "Child holon" },
      ],
      holons: [
        {
          holonId: "north_village",
          nodeId: "north_group",
          summary: "North village cottages",
          worldBounds: { min: [-40, 0, -2], max: [0, 40, 20] },
          localOrigin: [-20, 20, 0],
          ports: [{ id: "main_gate", kind: "gate", worldPosition: [0, 20, 0], worldDirection: [1, 0, 0], tolerance: 0.5 }],
          croppedReferences: [{ sourceReference: "reference", cropBox: [0.1, 0.25, 0.6, 0.75], label: "North crop" }],
        },
        {
          holonId: "south_dock",
          nodeId: "south_group",
          summary: "South wooden pier",
          worldBounds: { min: [5, -40, -2], max: [45, 0, 15] },
          localOrigin: [25, -20, 0],
        },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["valley"], budget: 4 },
          { name: "composition", criterionIds: ["valley"], budget: 2 },
          { name: "final", criterionIds: ["valley"], budget: 2 },
        ],
      },
    });
    approveGraph(store, parent);

    // Cannot extract substrate before parent builds iteration 1
    assert.throws(() => store.extractSubstrate(parent.id, "north_village"), /shared substrate/);

    // Stage 1: build shared substrate in parent
    store.edit(parent.id, "# build terrain");
    await store.settled();
    store.review(parent.id, {
      iteration: 1,
      inspectionId: parent.inspection!.id,
      criteria: [{ id: "valley", passed: true, evidence: "Terrain substrate built" }],
      referenceEvidence: [{ reference: "reference", observation: "Terrain matches slope", matches: true }],
      observations: [{
        criterionId: "valley",
        nodeId: "terrain",
        referenceView: "reference",
        target: "Valley terrain",
        actual: "Built",
        evidence: "Visible",
        sceneEvidence: "Terrain present",
      }],
      visualScore: 86,
      regressions: [],
      repairable: true,
      nextAction: "Extract holons",
    });
    // Parent advanced to composition edit; now extract both child holons!
    const childNorth = store.extractSubstrate(parent.id, "north_village");
    const childSouth = store.extractSubstrate(parent.id, "south_dock");
    await store.settled();

    assert.equal(childNorth.parentSceneId, parent.id);
    assert.equal(childNorth.holonId, "north_village");
    assert.equal(childNorth.autonomousComposition, true);
    assert.equal(parent.plan?.holons?.[0]?.childSceneId, childNorth.id);

    // Verify native-resolution PNG crop without upscaling (100x80 * [0.1..0.6, 0.25..0.75] = 50x40)
    const croppedPng = PNG.sync.read(readFileSync(store.path(childNorth, "reference")));
    assert.equal(croppedPng.width, 50);
    assert.equal(croppedPng.height, 40);
    assert.match(childNorth.reference?.label ?? "", /50x40px/);

    // Duplicate active extraction is rejected
    assert.throws(() => store.extractSubstrate(parent.id, "north_village"), /active child scene/);

    // Check readySceneIds lists both ready child scenes
    const snapBefore = store.snapshot(parent, "http://127.0.0.1:4312");
    assert.deepEqual(snapBefore.readySceneIds, [childNorth.id, childSouth.id]);

    // Plan childNorth (with cropped reference -> needs anchors)
    store.plan(childNorth.id, {
      summary: "North cottages",
      criteria: [{ id: "cottage", description: "Cottage and gate", severity: "blocker" }],
      steps: ["Build cottage", "Materialize"],
      visualThreshold: 80,
      referenceAnchors: [
        { id: "roof", description: "Cottage roof", targetBox: [0.2, 0.2, 0.8, 0.7] },
        { id: "plaza", description: "Stone plaza", targetBox: [0.1, 0.6, 0.9, 0.95] },
      ],
      graph: [{ id: "cottage", label: "Cottage", kind: "object", parentId: null, blenderObjectNames: ["Cottage"], description: "Stone cottage" }],
      assets: [{ nodeId: "cottage", kind: "structure", reason: "Procedural cottage" }],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["cottage"], budget: 3 },
          { name: "composition", criterionIds: ["cottage"], budget: 2 },
          { name: "materials", criterionIds: ["cottage"], budget: 2 },
          { name: "final", criterionIds: ["cottage"], budget: 2 },
        ],
      },
    });
    approveGraph(store, childNorth);

    // Iteration 1 on childNorth: holonBoundsCheck FAILS -> review cannot pass geometry, returns to "edit" autonomously!
    mock.holonBoundsCheck = {
      status: "failed",
      worldBounds: { min: [-40, 0, -2], max: [0, 40, 20] },
      measuredWorldBounds: { min: [-40, 0, 0], max: [6.2, 35, 12] },
      tolerance: [0.5, 0.5, 1.0],
      violations: [{ objectName: "Cottage", axis: "x", direction: "max", excess: 5.7 }],
    };
    mock.holonPortChecks = [{ portId: "main_gate", kind: "gate", status: "passed", tolerance: 0.5, positionError: 0.1, angleErrorDegrees: 2 }];

    store.edit(childNorth.id, "# oversized cottage");
    await store.settled();
    store.review(childNorth.id, {
      iteration: 1,
      inspectionId: childNorth.inspection!.id,
      criteria: [{ id: "cottage", passed: true, evidence: "Looks good subjectively" }],
      referenceEvidence: [{ reference: "reference", observation: "Visible", matches: true }],
      observations: [{
        criterionId: "cottage",
        nodeId: "cottage",
        referenceView: "reference",
        target: "In-bounds cottage",
        actual: "Oversized",
        evidence: "Render",
        sceneEvidence: "Summary",
      }],
      visualScore: 92,
      regressions: ["East wall crosses boundary"],
      repairs: ["Pull east wall inside x <= 0"],
      repairable: true,
      nextAction: "Move cottage inside worldBounds",
    });

    assert.equal(childNorth.stage, "edit", "Failed holonBoundsCheck must block stage advancement and trigger autonomous retry");
    assert.equal(store.workflowState(childNorth).phase, "geometry");
    assert.ok(childNorth.remainingGaps?.includes("holon_bounds"));

    // Iteration 2 on childNorth: bounds & port pass -> advances to composition!
    mock.holonBoundsCheck = {
      status: "passed",
      worldBounds: { min: [-40, 0, -2], max: [0, 40, 20] },
      measuredWorldBounds: { min: [-36, 4, 0], max: [-1, 36, 12] },
      tolerance: [0.5, 0.5, 1.0],
      violations: [],
    };
    store.edit(childNorth.id, "# fixed cottage inside bounds");
    await store.settled();
    store.review(childNorth.id, {
      iteration: 2,
      inspectionId: childNorth.inspection!.id,
      criteria: [{ id: "cottage", passed: true, evidence: "Inside bounds and port aligned" }],
      referenceEvidence: [{ reference: "reference", observation: "Matches crop", matches: true }],
      observations: [{
        criterionId: "cottage",
        nodeId: "cottage",
        referenceView: "reference",
        target: "In-bounds cottage",
        actual: "In-bounds",
        evidence: "Render",
        sceneEvidence: "holonBoundsCheck=passed",
      }],
      visualScore: 88,
      regressions: [],
      repairable: false,
      nextAction: "Proceed to composition",
    });
    assert.equal(store.workflowState(childNorth).phase, "composition");
    assert.equal(childNorth.stage, "edit");

    // Iteration 3 on childNorth (composition): edit auto-generates 5 local gray views, review autonomously approves composition -> materials!
    store.edit(childNorth.id, "# refine local camera composition");
    await store.settled();
    assert.equal(childNorth.reviewViews?.length, 5, "Child composition edit must generate 5 local gray views");
    store.review(childNorth.id, {
      iteration: 3,
      inspectionId: childNorth.inspection!.id,
      criteria: [{ id: "cottage", passed: true, evidence: "Five local views verified" }],
      referenceEvidence: [{ reference: "reference", observation: "Matches crop framing", matches: true }],
      referenceAlignment: [
        { id: "roof", renderBox: [0.21, 0.21, 0.79, 0.69], evidence: "Aligned roof" },
        { id: "plaza", renderBox: [0.11, 0.61, 0.89, 0.94], evidence: "Aligned plaza" },
      ],
      observations: [{
        criterionId: "cottage",
        nodeId: "cottage",
        referenceView: "reference",
        target: "Balanced composition",
        actual: "Balanced",
        evidence: "5-view check",
        sceneEvidence: "All bounds passed",
      }],
      visualScore: 90,
      regressions: [],
      repairable: false,
      nextAction: "Proceed to materials",
    });
    assert.equal(childNorth.compositionApproved, true, "Child holon must autonomously approve composition when all checks pass");
    assert.equal(store.workflowState(childNorth).phase, "materials");
    assert.equal(childNorth.stage, "edit");

    // Complete materials and final on childNorth
    for (const phase of ["materials", "final"] as const) {
      store.edit(childNorth.id, `# ${phase}`);
      await store.settled();
      store.review(childNorth.id, {
        iteration: childNorth.iteration,
        inspectionId: childNorth.inspection!.id,
        criteria: [{ id: "cottage", passed: true, evidence: `${phase} complete` }],
        referenceEvidence: [{ reference: "reference", observation: "Matches", matches: true }],
        ...(phase === "final" ? {
          referenceAlignment: [
            { id: "roof", renderBox: [0.21, 0.21, 0.79, 0.69], evidence: "Aligned" },
            { id: "plaza", renderBox: [0.11, 0.61, 0.89, 0.94], evidence: "Aligned" },
          ],
        } : {}),
        observations: [{
          criterionId: "cottage",
          nodeId: "cottage",
          referenceView: "reference",
          target: "Complete",
          actual: "Complete",
          evidence: "Render",
          sceneEvidence: "Summary",
        }],
        visualScore: 91,
        regressions: [],
        repairable: false,
        nextAction: "Done",
      });
    }
    assert.equal(childNorth.stage, "completed");

    // Verify recentTrajectory keeps only the last 3 reviews
    const northSnap = store.snapshot(childNorth, "http://127.0.0.1:4312");
    const trajectory = northSnap.recentTrajectory as { iteration: number }[];
    assert.equal(trajectory.length, 3);
    assert.deepEqual(trajectory.map((t) => t.iteration), [3, 4, 5]);

    // readySceneIds now lists only childSouth!
    assert.deepEqual(northSnap.readySceneIds, [childSouth.id]);

    // Test bubble-up on childSouth when stage budget is exhausted without passing
    mock.holonBoundsCheck = undefined;
    mock.holonPortChecks = undefined;
    store.plan(childSouth.id, {
      summary: "South pier",
      criteria: [{ id: "pier", description: "Wooden pier", severity: "blocker" }],
      steps: ["Build pier"],
      visualThreshold: 80,
      graph: [{ id: "pier", label: "Pier", kind: "object", parentId: null, blenderObjectNames: ["Pier"], description: "Timber pier" }],
      assets: [{ nodeId: "pier", kind: "structure", reason: "Procedural pier" }],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["pier"], budget: 2 },
          { name: "composition", criterionIds: ["pier"], budget: 1 },
          { name: "final", criterionIds: ["pier"], budget: 1 },
        ],
      },
    });
    approveGraph(store, childSouth);

    for (let round = 1; round <= 2; round++) {
      store.edit(childSouth.id, "# incomplete pier");
      await store.settled();
      store.review(childSouth.id, {
        iteration: round,
        inspectionId: childSouth.inspection!.id,
        criteria: [{ id: "pier", passed: false, evidence: "Missing pilings" }],
        observations: [{
          criterionId: "pier",
          nodeId: "pier",
          target: "Pier with pilings",
          actual: "Deck only",
          evidence: "Render",
          sceneEvidence: "Summary",
          reason: "Pilings omitted",
          correction: "Add support pilings",
          acceptance: "Pilings visible",
        }],
        visualScore: 60,
        regressions: [],
        repairable: true,
        nextAction: "Add pilings",
      });
    }
    assert.equal(childSouth.stage, "awaiting_review", "Budget exhaustion on child holon must bubble up awaiting_review");
    assert.ok(store.workflowState(childSouth).pendingDecision, "Coordinator must receive pendingDecision on child bubble-up");
  } finally {
    process.env.LOCAL_REFERENCE_ROOTS = prevRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeGraphExport validates effect_only volume nodes and maps <holonId>::<childNodeId> meshes", () => {
  const root = mkdtempSync(join(tmpdir(), "holon-export-test-"));
  try {
    const dir = join(root, "artifacts", "2");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "best.blend"), "blend");
    writeFileSync(join(root, "best.png"), "png");

    // Minimal valid GLB v2 containing Camera + one mesh tagged with "north_village::cottage"
    const gltfJson = JSON.stringify({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0, 1] }],
      nodes: [
        { name: "Camera", camera: 0 },
        { name: "north_village_Cottage", mesh: 0, extras: { scene_node_id: "north_village::cottage" } },
      ],
      cameras: [{ type: "perspective", perspective: { yfov: 0.7, znear: 0.1 } }],
      meshes: [{ primitives: [] }],
    });
    const paddedJson = gltfJson.padEnd(Math.ceil(gltfJson.length / 4) * 4, " ");
    const jsonBuf = Buffer.from(paddedJson, "utf8");
    const header = Buffer.alloc(20);
    header.write("glTF", 0, 4, "ascii");
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(20 + jsonBuf.length, 8);
    header.writeUInt32LE(jsonBuf.length, 12);
    header.writeUInt32LE(0x4e4f534a, 16);
    writeFileSync(join(dir, "final.glb"), Buffer.concat([header, jsonBuf]));

    writeFileSync(join(dir, "render-profile.json"), JSON.stringify({
      camera: { name: "Camera" },
      lights: [],
      effects: {
        fog: [{ name: "Valley_Fog", center: [0, 0, 5], size: [100, 100, 20], rotation: [1, 0, 0, 0], color: [1, 1, 1], density: 0.02, anisotropy: 0.1, heightFalloff: 0 }],
        shafts: [],
        depthOfField: null,
        issues: [],
      },
    }));

    // Case 1: Parent graph only has coarse group node -> "north_village::cottage" falls back to "north_group", and "valley_fog" resolves as "effect_only"
    writeGraphExport(
      dir,
      2,
      [
        { id: "north_group", label: "North Village", kind: "group", parentId: null, blenderObjectNames: [], description: "Holon group", status: "built" },
        { id: "valley_fog", label: "Valley Fog", kind: "object", parentId: null, blenderObjectNames: ["Valley_Fog"], description: "Atmospheric fog", status: "effect_only", sceneRole: "volume_effect" },
      ],
      "completed",
      [],
      undefined,
      root,
      [],
      [{ holonId: "north_village", nodeId: "north_group" }],
    );

    const exported = JSON.parse(readFileSync(join(dir, "scene-graph.json"), "utf8")) as {
      nodes: { id: string; status: string; gltfNodeIndices: number[] }[];
    };
    assert.equal(exported.nodes.find((n) => n.id === "north_group")?.status, "renderable");
    assert.deepEqual(exported.nodes.find((n) => n.id === "north_group")?.gltfNodeIndices, [1]);
    assert.equal(exported.nodes.find((n) => n.id === "valley_fog")?.status, "effect_only");

    // Case 2: Missing volume effect in render-profile.json throws on final delivery export
    assert.throws(() => writeGraphExport(
      dir,
      2,
      [
        { id: "north_group", label: "North Village", kind: "group", parentId: null, blenderObjectNames: [], description: "Holon group", status: "built" },
        { id: "missing_fog", label: "Missing Fog", kind: "object", parentId: null, blenderObjectNames: ["Nonexistent_Fog"], description: "Missing", status: "effect_only", sceneRole: "volume_effect" },
      ],
      "completed",
      [],
      undefined,
      root,
      [],
      [{ holonId: "north_village", nodeId: "north_group" }],
    ), /no exported volume effect/);

    // Case 3: Structural preview (geometry/composition work preview) allows deferred effect_only nodes cleanly
    writeFileSync(join(dir, "render-profile.json"), JSON.stringify({
      version: 1,
      previewMode: "structural",
      camera: { name: "Camera", type: "PERSP", lens: 35 },
      lights: [],
      vfx: {},
    }));
    writeGraphExport(
      dir,
      2,
      [
        { id: "north_group", label: "North Village", kind: "group", parentId: null, blenderObjectNames: [], description: "Holon group", status: "built" },
        { id: "god_ray_shafts", label: "God Ray Shafts", kind: "object", parentId: null, blenderObjectNames: ["God_Ray_Beams"], description: "Deferred to lighting_base", status: "effect_only", sceneRole: "volume_effect" },
      ],
      "awaiting_review",
      [],
      { blend: "best.blend", render: "best.png", kind: "best", purpose: "work", phase: "geometry" },
      root,
      [],
      [{ holonId: "north_village", nodeId: "north_group" }],
    );
    const structuralGraph = JSON.parse(readFileSync(join(dir, "scene-graph.json"), "utf8")) as {
      nodes: { id: string; status: string }[];
    };
    assert.equal(structuralGraph.nodes.find((n) => n.id === "god_ray_shafts")?.status, "effect_only");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
