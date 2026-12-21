import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import * as refChecksMod from "../src/service/reference-checks.js";
import {
  freezeReferenceChecks,
  measureReferenceChecks,
  referenceOverlay,
  type ReferenceCheck,
  type ReferenceCapture,
} from "../src/service/reference-checks.js";
import { SceneStore, type Plan, type SceneNode } from "../src/service/store.js";
import { verifyAssetStrategy, type AssetRequirement } from "../src/service/workflow-guards.js";
import * as blenderMod from "../src/service/blender.js";
import { factorGuardCode } from "../src/service/blender.js";
import type { BlenderExecutor } from "../src/service/blender-pool.js";

function buildValidGlbBuffer(meshCount: number, primitivesPerMesh = 1): Buffer {
  const jsonObj = {
    asset: { version: "2.0" },
    meshes: Array.from({ length: meshCount }, () => ({
      primitives: Array.from({ length: primitivesPerMesh }, () => ({ attributes: { POSITION: 0 } })),
    })),
    nodes: Array.from({ length: meshCount }, (_, idx) => ({ mesh: idx })),
  };
  let jsonText = JSON.stringify(jsonObj);
  while (Buffer.byteLength(jsonText, "utf8") % 4 !== 0) jsonText += " ";
  const jsonBytes = Buffer.from(jsonText, "utf8");
  const totalLen = 12 + 8 + jsonBytes.length;
  const buf = Buffer.alloc(totalLen);
  buf.write("glTF", 0, 4, "ascii");
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(totalLen, 8);
  buf.writeUInt32LE(jsonBytes.length, 12);
  buf.writeUInt32LE(0x4e4f534a, 16); // "JSON"
  jsonBytes.copy(buf, 20);
  return buf;
}

const sampleGraph: SceneNode[] = [
  { id: "terrain", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Terrain"], description: "Slope", sceneRole: "terrain" },
  { id: "castle", label: "Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle"], description: "Hero castle", sceneRole: "subject" },
  { id: "trees", label: "Trees", kind: "object", parentId: null, blenderObjectNames: ["Tree_Inst_0"], description: "Scattered trees", sceneRole: "scatter_layer" },
];

test("Task 1: freezeReferenceChecks, measureReferenceChecks, applyConsistencyTolerances, and referenceOverlay support kind=silhouette", () => {
  const validChecks = [
    {
      id: "slope_silhouette",
      kind: "silhouette",
      reference: "reference",
      nodeId: "terrain",
      targetPolygon: [[0.0, 0.42], [1.0, 0.72], [1.0, 1.0], [0.0, 1.0]],
      tolerance: 0.25,
    },
    {
      id: "castle_aux_silhouette",
      kind: "silhouette",
      reference: "reference-2",
      nodeId: "castle",
      objectName: "Castle",
      targetPolygon: [[0.55, 0.12], [0.92, 0.18], [0.92, 0.65], [0.55, 0.60]],
      tolerance: 0.24,
    },
  ] as unknown as ReferenceCheck[];

  const frozen = freezeReferenceChecks([], validChecks, ["reference", "reference-2"], sampleGraph);
  assert.equal(frozen.length, 2);
  assert.equal((frozen[0] as unknown as { kind: string }).kind, "silhouette");

  // Reject < 4 vertices or out-of-range polygon points
  assert.throws(() => freezeReferenceChecks([], [
    {
      id: "too_few_pts",
      kind: "silhouette",
      reference: "reference",
      nodeId: "terrain",
      targetPolygon: [[0.1, 0.2], [0.5, 0.2], [0.3, 0.8]],
      tolerance: 0.25,
    } as unknown as ReferenceCheck,
  ], ["reference"], sampleGraph), /silhouette/i);

  assert.throws(() => freezeReferenceChecks([], [
    {
      id: "oob_pt",
      kind: "silhouette",
      reference: "reference",
      nodeId: "terrain",
      targetPolygon: [[0.1, 0.2], [1.2, 0.2], [0.8, 0.8], [0.1, 0.8]],
      tolerance: 0.25,
    } as unknown as ReferenceCheck,
  ], ["reference"], sampleGraph), /silhouette/i);

  // Check primary_anchored tolerance scaling (1.5x on auxiliary reference-2, unchanged on primary reference)
  const applyConsistency = (refChecksMod as unknown as {
    applyConsistencyTolerances?: (checks: ReferenceCheck[], mode?: "strict_euclidean" | "primary_anchored") => ReferenceCheck[];
  }).applyConsistencyTolerances;
  assert.equal(typeof applyConsistency, "function");
  const scaled = applyConsistency!(frozen, "primary_anchored");
  assert.equal(scaled[0]!.tolerance, 0.25);
  assert.ok(Math.abs(scaled[1]!.tolerance - 0.36) < 1e-6);

  // Measure IoU -> maxError = 1 - iou
  const captures = [
    {
      id: "slope_silhouette",
      camera: "Reference Camera 1",
      iou: 0.82,
      actualBox: [0.0, 0.43, 1.0, 1.0],
      objectNames: ["Terrain"],
      samples: [],
    },
    {
      id: "castle_aux_silhouette",
      camera: "Reference Camera 2",
      iou: 0.66, // 1 - 0.66 = 0.34 <= 0.36 (passes under primary_anchored, would fail 0.24 under strict_euclidean!)
      actualBox: [0.52, 0.14, 0.90, 0.66],
      objectNames: ["Castle"],
      samples: [],
    },
  ] as unknown as ReferenceCapture[];

  const strictMeasured = measureReferenceChecks(frozen, captures);
  assert.equal(strictMeasured[0]!.status, "passed");
  assert.ok(Math.abs(strictMeasured[0]!.maxError! - 0.18) < 1e-6);
  assert.equal(strictMeasured[1]!.status, "failed");

  const anchoredMeasured = measureReferenceChecks(scaled, captures);
  assert.equal(anchoredMeasured[1]!.status, "passed");

  // Verify cyan polygon contour rendered by referenceOverlay
  const png = new PNG({ width: 40, height: 30 });
  for (let i = 0; i < 40 * 30 * 4; i += 4) {
    png.data[i] = 30; png.data[i + 1] = 30; png.data[i + 2] = 30; png.data[i + 3] = 255;
  }
  const out = PNG.sync.read(referenceOverlay(PNG.sync.write(png), [strictMeasured[0]!]));
  // Left vertical edge from [0.0, 0.42] to [0.0, 1.0] at col=0, row=20 should be cyan [42, 225, 255]
  const cyanIdx = (20 * 40 + 0) * 4;
  assert.deepEqual([out.data[cyanIdx], out.data[cyanIdx + 1], out.data[cyanIdx + 2]], [42, 225, 255]);
});

test("Task 2: verifyAssetStrategy accepts kind=prototype and extracts glbMaxMeshDatablocks from GLB JSON chunk", () => {
  const dir = mkdtempSync(join(tmpdir(), "proto-asset-"));
  try {
    const glbPath = join(dir, "pine_tree.glb");
    writeFileSync(glbPath, buildValidGlbBuffer(2, 1));
    const req = { nodeId: "trees", kind: "prototype", reason: "Repeated conifer tree prototype" } as unknown as AssetRequirement;
    const verified = verifyAssetStrategy(dir, req, {
      nodeId: "trees",
      providers: ["canova"],
      provider: "canova",
      taskId: "task_tree_01",
      artifactPath: glbPath,
      evidence: "Generated single conifer prototype GLB",
    });
    assert.equal((verified as unknown as { glbMaxMeshDatablocks?: number }).glbMaxMeshDatablocks, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Task 2: SceneStore.plan enforces referenceConsistency, per-view mask checks, and continuous structure role on multi-view reconstructions", async () => {
  const root = mkdtempSync(join(tmpdir(), "v3-plan-guards-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const png = new PNG({ width: 32, height: 24 });
    const p1 = join(root, "r1.png"), p2 = join(root, "r2.png");
    writeFileSync(p1, PNG.sync.write(png));
    writeFileSync(p2, PNG.sync.write(png));
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        return { objectCount: 0, objects: [] };
      },
    };
    const store = new SceneStore(root, fakeBlender);
    const scene = store.create("实现如图所示的场景", undefined, [
      { local_path: p1, attachmentNumber: 1, label: "Main view" },
      { local_path: p2, attachmentNumber: 2, label: "Side view" },
    ]);
    await store.settled();

    const basePlan = {
      summary: "Meadow castle and trees",
      criteria: [{ id: "c_all", description: "Match reference views", severity: "blocker" as const }],
      steps: ["Build geometry and align cameras"],
      visualThreshold: 85,
      graph: sampleGraph,
      referenceAnchors: [
        { id: "a1", description: "Terrain", targetBox: [0.0, 0.4, 1.0, 1.0] as [number, number, number, number] },
        { id: "a2", description: "Castle", targetBox: [0.5, 0.1, 0.9, 0.65] as [number, number, number, number] },
      ],
      workflow: {
        stages: [
          { name: "geometry" as const, criterionIds: ["c_all"], budget: 3 },
          { name: "composition" as const, criterionIds: ["c_all"], budget: 3 },
          { name: "final" as const, criterionIds: ["c_all"], budget: 2 },
        ],
      },
    };

    // 1. Missing referenceConsistency on 2-view >=3-subject reconstruction -> must throw
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      assets: [
        { nodeId: "terrain", kind: "structure", reason: "Continuous terrain" },
        { nodeId: "castle", kind: "object", reason: "Hero castle" },
        { nodeId: "trees", kind: "prototype" as unknown as "object", reason: "Scattered trees" },
      ],
      referenceChecks: [
        { id: "c1_sil", kind: "box", reference: "reference", nodeId: "castle", targetBox: [0.5, 0.1, 0.9, 0.65], tolerance: 0.08 },
        { id: "c2_sil", kind: "box", reference: "reference-2", nodeId: "castle", targetBox: [0.3, 0.1, 0.7, 0.65], tolerance: 0.08 },
      ],
    } as Plan), /referenceConsistency/i);

    // 2. Pure point/edge checks without box or silhouette on reference-2 -> must throw
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      referenceConsistency: "primary_anchored",
      assets: [
        { nodeId: "terrain", kind: "structure", reason: "Continuous terrain" },
        { nodeId: "castle", kind: "object", reason: "Hero castle" },
        { nodeId: "trees", kind: "prototype" as unknown as "object", reason: "Scattered trees" },
      ],
      referenceChecks: [
        { id: "c1_box", kind: "box", reference: "reference", nodeId: "castle", targetBox: [0.5, 0.1, 0.9, 0.65], tolerance: 0.08 },
        { id: "c2_pt_only", kind: "point", reference: "reference-2", nodeId: "castle", landmarkId: "spire", target: [0.5, 0.2], tolerance: 0.05 },
      ],
    } as unknown as Plan), /box|silhouette/i);

    // 3. Discrete scatter_layer / subject node declared as kind="structure" -> must throw
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      referenceConsistency: "primary_anchored",
      assets: [
        { nodeId: "terrain", kind: "structure", reason: "Continuous terrain" },
        { nodeId: "castle", kind: "object", reason: "Hero castle" },
        { nodeId: "trees", kind: "structure", reason: "Trying to hand-build trees with bmesh spheres" },
      ],
      referenceChecks: [
        { id: "c1_box", kind: "box", reference: "reference", nodeId: "castle", targetBox: [0.5, 0.1, 0.9, 0.65], tolerance: 0.08 },
        { id: "c2_box", kind: "box", reference: "reference-2", nodeId: "castle", targetBox: [0.3, 0.1, 0.7, 0.65], tolerance: 0.08 },
      ],
    } as unknown as Plan), /structure|prototype|object/i);

    // 4. Valid plan with primary_anchored, prototype trees, object castle, continuous terrain, and silhouette/box per view -> succeeds!
    const planned = store.plan(scene.id, {
      ...basePlan,
      referenceConsistency: "primary_anchored",
      assets: [
        { nodeId: "terrain", kind: "structure", reason: "Continuous terrain" },
        { nodeId: "castle", kind: "object", reason: "Hero castle" },
        { nodeId: "trees", kind: "prototype" as unknown as "object", reason: "Scattered trees" },
      ],
      referenceChecks: [
        {
          id: "c1_sil",
          kind: "silhouette",
          reference: "reference",
          nodeId: "terrain",
          targetPolygon: [[0.0, 0.42], [1.0, 0.72], [1.0, 1.0], [0.0, 1.0]],
          tolerance: 0.25,
        },
        { id: "c2_box", kind: "box", reference: "reference-2", nodeId: "castle", targetBox: [0.3, 0.1, 0.7, 0.65], tolerance: 0.08 },
      ],
    } as unknown as Plan);
    assert.equal(planned.stage, "edit");

    const patched = store.planPatch(scene.id, {
      requestId: "update-primary-silhouette",
      expectedIteration: planned.iteration,
      expectedPhase: "geometry",
      expectedStatus: "edit",
      expectedUpdatedAt: planned.updatedAt,
      additionalBudget: 1,
      feedback: "Refine the primary terrain silhouette.",
      sourceGapIds: ["primary-terrain"],
      upsertReferenceChecks: [{ ...planned.plan!.referenceChecks![0]!, tolerance: 0.24 }],
    });
    assert.equal(patched.plan?.referenceChecks?.find(c => c.id === "c2_box")?.tolerance, 0.08,
      "Changing the primary check must preserve the auxiliary check's base tolerance");
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 3: geometry phase runs reference checks, prefers textured alignment preview, gates coarse silhouette, and factorGuardCode freezes parented landmark matrix_local", async () => {
  // Check factorGuardCode("composition") locks parented scene_landmark_id matrix_local
  const [compBefore, compAfter] = factorGuardCode("composition");
  assert.ok(compBefore.includes("scene_landmark_id") && compBefore.includes("matrix_local"), "composition guard must snapshot parented landmark matrix_local");
  assert.ok(compAfter.includes("Stage scope violation"), "composition guard must enforce frozen geometry including landmarks");

  // Check texturedReferenceRendersCode helper exists
  const texturedFn = (blenderMod as unknown as {
    texturedReferenceRendersCode?: (shots: { cameraName: string; image: string; output: string }[]) => string;
  }).texturedReferenceRendersCode;
  assert.equal(typeof texturedFn, "function");
  const texCode = texturedFn!([{ cameraName: "Reference Camera 1", image: "/tmp/ref.png", output: "/tmp/out.png" }]);
  assert.ok(texCode.includes("TEXTURE") && texCode.includes("RGB"));

  const root = mkdtempSync(join(tmpdir(), "v3-geom-gate-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const refPng = new PNG({ width: 32, height: 24 });
    const p1 = join(root, "r1.png");
    writeFileSync(p1, PNG.sync.write(refPng));

    let currentIou = 0.25; // Iteration 1 fails coarse silhouette gate (1 - 0.25 = 0.75 > 0.45)!
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        // Write gray structural render AND colored textured render when requested
        for (const m of code.matchAll(/filepath\s*=\s*("([^"]+\.png)"|'([^']+\.png)')/g)) {
          const out = m[2] ?? m[3];
          if (out) {
            const p = new PNG({ width: 32, height: 24 });
            p.data[0] = out.includes("-textured-") ? 200 : 80;
            p.data[3] = 255;
            writeFileSync(out, PNG.sync.write(p));
          }
        }
        for (const m of code.matchAll(/"output":\s*"([^"]+\.png)"/g)) {
          const out = m[1]!;
          const p = new PNG({ width: 32, height: 24 });
          p.data[0] = out.includes("-textured-") ? 210 : 80;
          p.data[3] = 255;
          writeFileSync(out, PNG.sync.write(p));
        }
        return {
          objectCount: 3,
          objects: [{ name: "Terrain", type: "MESH" }, { name: "Castle", type: "MESH" }, { name: "Tree_Inst_0", type: "EMPTY" }],
          camera: "MainCam",
          referenceCaptures: [
            {
              id: "slope_sil",
              camera: "MainCam",
              iou: currentIou,
              actualBox: [0.0, 0.65, 1.0, 1.0],
              objectNames: ["Terrain"],
              samples: [],
            },
          ],
        };
      },
    };

    const store = new SceneStore(root, fakeBlender);
    const scene = store.create("实现如图所示的场景", { local_path: p1, attachmentNumber: 1, label: "Primary" });
    await store.settled();

    const castleGlb = join(store.path(scene, "artifacts"), "castle.glb");
    const treeGlb = join(store.path(scene, "artifacts"), "tree.glb");
    writeFileSync(castleGlb, buildValidGlbBuffer(1));
    writeFileSync(treeGlb, buildValidGlbBuffer(1));

    store.plan(scene.id, {
      summary: "Single-view castle slope reconstruction",
      criteria: [{ id: "c1", description: "Slope and castle match reference", severity: "blocker" }],
      steps: ["Build geometry, refine composition"],
      visualThreshold: 80,
      referenceConsistency: "primary_anchored",
      graph: sampleGraph,
      assets: [
        { nodeId: "terrain", kind: "structure", reason: "Continuous terrain" },
        { nodeId: "castle", kind: "object", reason: "Hero castle" },
        { nodeId: "trees", kind: "prototype" as unknown as "object", reason: "Tree prototype" },
      ],
      referenceAnchors: [
        { id: "a1", description: "Terrain", targetBox: [0.0, 0.4, 1.0, 1.0] },
        { id: "a2", description: "Castle", targetBox: [0.5, 0.1, 0.9, 0.65] },
      ],
      referenceChecks: [
        {
          id: "slope_sil",
          kind: "silhouette",
          reference: "reference",
          nodeId: "terrain",
          targetPolygon: [[0.0, 0.42], [1.0, 0.72], [1.0, 1.0], [0.0, 1.0]],
          tolerance: 0.20,
        },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c1"], budget: 3 },
          { name: "composition", criterionIds: ["c1"], budget: 3 },
          { name: "final", criterionIds: ["c1"], budget: 2 },
        ],
      },
    } as unknown as Plan);

    store.reviewGraph(scene.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "ok" })),
      referenceEvidence: [{ reference: "reference", observation: "Slope descends left-to-right" }],
    });
    store.recordAsset(scene.id, {
      nodeId: "castle", providers: ["canova"], provider: "canova", taskId: "t_castle", artifactPath: castleGlb, evidence: "ok",
    });
    store.recordAsset(scene.id, {
      nodeId: "trees", providers: ["canova"], provider: "canova", taskId: "t_tree", artifactPath: treeGlb, evidence: "ok",
    });

    // Iteration 1 in geometry: measurements are recorded for diagnostics, texturedFile is populated,
    // and uncalibrated 2D silhouette IoU=0.25 must NOT block geometry exit once isolated 3D asset criteria pass.
    store.edit(scene.id, "pass");
    await store.settled();
    const geomMeasurements = scene.inspection?.summary.referenceMeasurements as { id: string; maxError?: number }[] | undefined;
    assert.equal(geomMeasurements?.length, 1, "geometry phase must run referenceMeasurements on iteration 1");
    assert.ok(Math.abs(geomMeasurements![0]!.maxError! - 0.75) < 1e-6);

    const alignEv = store.referenceAlignmentEvidence(scene, "reference") as { file: string; texturedFile?: string } | undefined;
    assert.equal(alignEv?.file, "renders/iteration-1.png", "structural render file path must stay unchanged");
    assert.ok(alignEv?.texturedFile?.includes("iteration-1-textured-reference.png"), "texturedFile must be generated for alignment overlay");

    store.review(scene.id, {
      iteration: 1,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c1", passed: true, evidence: "Isolated 3D assets verified" }],
      referenceEvidence: [{ reference: "reference", observation: "3D asset shapes match reference", matches: true }],
      observations: [{
        criterionId: "c1", nodeId: "terrain", referenceView: "reference", target: "Terrain mesh", actual: "Built",
        evidence: "local_crops", sceneEvidence: "Isolated mesh clean",
      }],
      visualScore: 85,
      regressions: [],
      repairable: true,
      nextAction: "Advance to composition for camera and silhouette alignment",
    });
    assert.equal(store.workflowState(scene).phase, "composition", "Uncalibrated 2D silhouette IoU=0.25 must not block geometry exit!");

    // Iteration 2 in composition: IoU=0.25 MUST block composition exit and surface 2D->3D alignment deltas!
    store.edit(scene.id, "pass");
    await store.settled();
    const okAlignment = (scene.plan?.referenceAnchors ?? []).map((anchor) => ({
      id: anchor.id,
      renderBox: anchor.targetBox,
      evidence: "Anchor measured in composition",
    }));
    store.review(scene.id, {
      iteration: 2,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c1", passed: true, evidence: "Assets built" }],
      referenceEvidence: [{ reference: "reference", observation: "Slope too flat in primary camera", matches: true }],
      referenceAlignment: okAlignment,
      observations: [{
        criterionId: "c1", nodeId: "terrain", referenceView: "reference", target: "Diagonal slope", actual: "Flat",
        evidence: "alignment", sceneEvidence: "IoU=0.25",
      }],
      visualScore: 85,
      regressions: [],
      repairable: true,
      nextAction: "Tilt slope to match diagonal silhouette",
    });
    assert.equal(scene.stage, "edit", "Silhouette failure (IoU=0.25) must block composition exit and loop back to edit!");
    assert.equal(store.workflowState(scene).phase, "composition", "Must remain in composition stage");
    assert.deepEqual(scene.remainingGaps, ["reference_check:slope_sil"]);
    currentIou = 0.72;

    // Iteration 3 in composition: if Camera 1 is occluded (black screen), failing review accepts [0,0,0,0] anchor boxes
    // with alignmentMaxError=1 and returns to edit, while a passing review still rejects [0,0,0,0].
    store.edit(scene.id, "pass");
    await store.settled();
    assert.equal(scene.stage, "review");
    const zeroAlignment = (scene.plan?.referenceAnchors ?? []).map((anchor) => ({
      id: anchor.id,
      renderBox: [0, 0, 0, 0] as [number, number, number, number],
      evidence: "Occluded by foreground mountain mesh in primary camera",
    }));
    assert.throws(() => store.review(scene.id, {
      iteration: 3,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c1", passed: true, evidence: "Claimed pass despite occlusion" }],
      referenceEvidence: [{ reference: "reference", observation: "Visible", matches: true }],
      referenceAlignment: zeroAlignment,
      observations: [{
        criterionId: "c1", nodeId: "terrain", referenceView: "reference", target: "Diagonal slope", actual: "Occluded",
        evidence: "Render", sceneEvidence: "Zero visible pixels",
      }],
      visualScore: 90,
      regressions: [],
      repairable: true,
      nextAction: "None",
    }), /valid normalized render box/);
    store.review(scene.id, {
      iteration: 3,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c1", passed: false, evidence: "Main camera occluded by mountain mesh" }],
      referenceEvidence: [{ reference: "reference", observation: "Main view blocked by mountain", matches: false }],
      referenceAlignment: zeroAlignment,
      observations: [{
        criterionId: "c1", nodeId: "terrain", referenceView: "reference", target: "Diagonal slope", actual: "Occluded",
        evidence: "Render", sceneEvidence: "Zero visible pixels",
        reason: "Camera 1 backed into mountains mesh", correction: "Move Camera 1 inside valley", acceptance: "Castle and slope visible in Camera 1",
      }],
      visualScore: 20,
      regressions: ["Main camera occluded"],
      repairable: true,
      nextAction: "Move Camera 1 inside valley",
    });
    assert.equal(scene.stage, "edit", "Failing review with [0,0,0,0] occluded anchors must unlock back to edit");
    assert.equal(scene.reviews.at(-1)?.alignmentMaxError, 1);
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});
