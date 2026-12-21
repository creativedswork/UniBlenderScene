import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  buildDepthDiffPanel,
  compareDepthViews,
  depthCaptureCode,
  type BlenderDepthCaptureData,
  type DepthMap,
} from "../src/service/depth-comparison.js";
import { compositionOptimizeCode } from "../src/service/spatial.js";
import { SceneStore, type Plan } from "../src/service/store.js";
import { createMcpServer } from "../src/service/server.js";
import type { BlenderExecutor } from "../src/service/blender-pool.js";
import type { DepthEstimator } from "../src/service/depth-estimator.js";

function makeStructuredPng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const band = y < height * 0.35 ? 60 : y < height * 0.65 ? 140 : 210;
      const checker = (((x >> 2) + (y >> 2)) & 1) ? 20 : -20;
      png.data[idx] = Math.max(0, Math.min(255, band + checker));
      png.data[idx + 1] = Math.max(0, Math.min(255, band - checker));
      png.data[idx + 2] = Math.max(0, Math.min(255, 180 - Math.floor(y / 2)));
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

test("P0.1: detects high-camera telephoto perspective compression even when global Spearman > 0.85 and blocks severe_mismatch", () => {
  const width = 120;
  const height = 72;
  const refValues = new Float32Array(width * height);
  const capDepths = new Array<number>(width * height).fill(0);
  const capNodes = new Array<number>(width * height).fill(-1);
  const nodeIds = ["castle_complex", "giant_windmill", "meadow_terrain", "wildflower_meadow_scatter"];

  let valid = 0;
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const idx = y * width + x;
      const inCastle = nx >= 0.25 && nx <= 0.62 && ny >= 0.22 && ny <= 0.54;
      const inWindmill = nx >= 0.68 && nx <= 0.80 && ny >= 0.32 && ny <= 0.55;

      // Reference: true low eye-level wide-angle meadow (foreground wildflowers 1.5m -> disp=1.0, castle far -> disp=0.04).
      if (inCastle) {
        refValues[idx] = 0.045;
      } else if (inWindmill) {
        refValues[idx] = 0.032;
      } else if (ny >= 0.50) {
        const t = (ny - 0.50) / 0.50;
        refValues[idx] = 0.04 + (t ** 2.6) * 0.96;
      } else {
        refValues[idx] = 0.0;
      }

      // Render: floating high camera (z=15.5m, telephoto) -> nearest wildflowers are 34m away, castle is 118m (3.5x depth ratio!).
      let z = 0;
      let nidx = -1;
      if (inCastle) {
        z = 118.0;
        nidx = 0;
      } else if (inWindmill) {
        z = 130.0;
        nidx = 1;
      } else if (ny >= 0.50) {
        const t = (ny - 0.50) / 0.50;
        z = 115.0 - t * 80.0; // 115m down to 35m (compressed range!)
        nidx = ny >= 0.78 ? 3 : 2;
      }
      if (z > 0) {
        capDepths[idx] = z;
        capNodes[idx] = nidx;
        valid++;
      }
    }
  }

  const res = compareDepthViews(
    { width, height, values: refValues },
    {
      reference: "reference",
      camera: "Reference Camera 1",
      width,
      height,
      overheadView: false,
      validFraction: Number((valid / (width * height)).toFixed(4)),
      minDepth: 35,
      maxDepth: 130,
      nodeIds,
      depths: capDepths,
      nodeIndices: capNodes,
    },
    {
      reference: "reference",
      estimator: "test-depth",
      nodeRoles: {
        castle_complex: "architecture",
        giant_windmill: "architecture",
        meadow_terrain: "terrain",
        wildflower_meadow_scatter: "scatter_layer",
      },
    },
  );

  // Global monotonic ordering is still high (> 0.85), just like the real Zelda castle run!
  assert.ok(res.metrics.spearmanRho >= 0.85, `Expected high global Spearman, got ${res.metrics.spearmanRho}`);
  assert.ok(res.metrics.siLogRmse !== undefined && res.metrics.siLogRmse > 0.2, `Expected significant siLogRmse, got ${res.metrics.siLogRmse}`);
  // Yet perspectiveDiagnosis catches telephoto/high-camera compression and blocks composition!
  assert.equal(res.metrics.perspectiveDiagnosis?.status, "compressed_telephoto_or_high_camera", JSON.stringify(res.metrics.perspectiveDiagnosis));
  assert.ok((res.metrics.perspectiveDiagnosis?.compressionFactor ?? 0) >= 2.6, JSON.stringify(res.metrics.perspectiveDiagnosis));
  assert.equal(res.metrics.severity, "severe_mismatch", JSON.stringify(res.metrics));
  const castleDiag = res.metrics.nodeDiagnostics.find((d) => d.nodeId === "castle_complex");
  assert.ok(castleDiag, "Expected castle_complex node diagnostic");
  assert.equal(castleDiag.medianRenderMeters, 118);
  assert.match(res.metrics.perspectiveDiagnosis!.hint, /Lower camera height/i);
});

test("P0.2: detects pairwise front-to-back depth ordering inversion between prominent structures", () => {
  const width = 96;
  const height = 64;
  const refValues = new Float32Array(width * height);
  const capDepths = new Array<number>(width * height).fill(0);
  const capNodes = new Array<number>(width * height).fill(-1);
  const nodeIds = ["castle_central_keep", "giant_windmill", "meadow_terrain"];

  let valid = 0;
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const idx = y * width + x;
      const inKeep = nx >= 0.30 && nx <= 0.56 && ny >= 0.18 && ny <= 0.60;
      const inWindmill = nx >= 0.72 && nx <= 0.88 && ny >= 0.30 && ny <= 0.62;

      // Reference: central keep is MUCH closer (0.55) than distant windmill behind bastion (0.12).
      if (inKeep) {
        refValues[idx] = 0.55;
      } else if (inWindmill) {
        refValues[idx] = 0.12;
      } else if (ny >= 0.62) {
        const t = (ny - 0.62) / 0.38;
        refValues[idx] = 0.45 + t * 0.55;
      } else {
        refValues[idx] = 0.0;
      }

      // Render: windmill is physically CLOSER (64m) than central keep (74m)!
      let z = 0;
      let nidx = -1;
      if (inKeep) {
        z = 74.0;
        nidx = 0;
      } else if (inWindmill) {
        z = 64.0;
        nidx = 1;
      } else if (ny >= 0.62) {
        const t = (ny - 0.62) / 0.38;
        z = 60.0 - t * 40.0;
        nidx = 2;
      }
      if (z > 0) {
        capDepths[idx] = z;
        capNodes[idx] = nidx;
        valid++;
      }
    }
  }

  const res = compareDepthViews(
    { width, height, values: refValues },
    {
      reference: "reference-2",
      camera: "Reference Camera 2",
      width,
      height,
      overheadView: false,
      validFraction: Number((valid / (width * height)).toFixed(4)),
      minDepth: 20,
      maxDepth: 74,
      nodeIds,
      depths: capDepths,
      nodeIndices: capNodes,
    },
    {
      reference: "reference-2",
      estimator: "test-depth",
      consistency: "primary_anchored",
      nodeRoles: {
        castle_central_keep: "architecture",
        giant_windmill: "architecture",
        meadow_terrain: "terrain",
      },
    },
  );

  assert.ok((res.metrics.orderingViolations?.length ?? 0) >= 1, JSON.stringify(res.metrics));
  const flip = res.metrics.orderingViolations![0]!;
  assert.equal(flip.frontNodeId, "castle_central_keep");
  assert.equal(flip.backNodeId, "giant_windmill");
  assert.equal(flip.frontMedianMeters, 74);
  assert.equal(flip.backMedianMeters, 64);
  assert.equal(res.metrics.severity, "severe_mismatch", JSON.stringify(res.metrics));
});

test("P1: masks excluded multi-view conflict boxes and excluded auxiliary nodes without polluting hotspots", () => {
  const width = 96;
  const height = 64;
  const refValues = new Float32Array(width * height);
  const capDepths = new Array<number>(width * height).fill(0);
  const capNodes = new Array<number>(width * height).fill(-1);
  const nodeIds = ["castle_complex", "giant_windmill", "meadow_terrain"];

  let valid = 0;
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const idx = y * width + x;
      const inCastle = nx >= 0.35 && nx <= 0.65 && ny >= 0.25 && ny <= 0.65;
      const inRefWrongWindmill = nx >= 0.14 && nx <= 0.30 && ny >= 0.08 && ny <= 0.34;
      const inRenEastWindmill = nx >= 0.72 && nx <= 0.86 && ny >= 0.42 && ny <= 0.64;

      if (inCastle) {
        refValues[idx] = 0.55;
      } else if (inRefWrongWindmill) {
        refValues[idx] = 0.70; // AI-hallucinated northwest windmill in View 3!
      } else if (ny >= 0.20) {
        const t = (ny - 0.20) / 0.80;
        refValues[idx] = 0.18 + t * 0.82;
      } else {
        refValues[idx] = 0.0;
      }

      let disp = 0;
      let nidx = -1;
      if (inCastle) {
        disp = 0.55;
        nidx = 0;
      } else if (inRenEastWindmill) {
        disp = 0.72; // Primary-anchored east windmill rendered on right!
        nidx = 1;
      } else if (ny >= 0.20) {
        const t = (ny - 0.20) / 0.80;
        disp = 0.18 + t * 0.82;
        nidx = 2;
      }
      if (disp > 0) {
        capDepths[idx] = Number((20.0 / disp).toFixed(4));
        capNodes[idx] = nidx;
        valid++;
      }
    }
  }

  const masked = compareDepthViews(
    { width, height, values: refValues },
    {
      reference: "reference-3",
      camera: "Reference Camera 3",
      width,
      height,
      overheadView: true,
      validFraction: Number((valid / (width * height)).toFixed(4)),
      minDepth: 20,
      maxDepth: 112,
      nodeIds,
      depths: capDepths,
      nodeIndices: capNodes,
    },
    {
      reference: "reference-3",
      estimator: "test-depth",
      consistency: "primary_anchored",
      ignoreBoxes: [[0.14, 0.08, 0.30, 0.34]],
      excludedNodeIds: ["giant_windmill"],
    },
  );

  assert.equal(masked.metrics.severity, "aligned", JSON.stringify(masked.metrics));
  assert.ok((masked.metrics.ignoredFraction ?? 0) > 0.04);
  assert.ok(!masked.metrics.nodeDiagnostics.some((d) => d.nodeId === "giant_windmill"));
  const png = PNG.sync.read(buildDepthDiffPanel(masked, 180));
  assert.equal(png.width, 180 * 3 + 8 * 4);
});

test("P0.3 + P2: depthCaptureCode preserves horizon mountains at 240px and scene_optimize supports optimizeCameras mode", async () => {
  const pyDepth = depthCaptureCode(
    [{ reference: "reference", image: "/tmp/ref.png", render: "/tmp/r.png", output: "/tmp/d.json" }],
    [{ id: "distant_mountains", label: "Mountains", kind: "object", parentId: null, blenderObjectNames: ["Mountains"], description: "Horizon peaks", sceneRole: "background_envelope" }],
    "/tmp/current.blend",
  );
  assert.match(pyDepth, /_is_sky_dome_mesh/);
  assert.match(pyDepth, /maxEdge\\":240/);

  const pyOpt = compositionOptimizeCode({
    graph: [{ id: "castle", parentId: null, sceneRole: "architecture", blenderObjectNames: ["Castle"] }],
    views: [{ reference: "reference", camera: "Reference Camera 1", checks: [] }],
    optimizeCameras: true,
    movableNodeIds: [],
    translationStep: 6,
    lensStepMm: 6,
    rotationStepDegrees: 4,
    passes: 3,
  });
  assert.match(pyOpt, /CompositionOptimizer/);
  assert.match(pyOpt, /dolly_zoom_low/);

  // MCP end-to-end test of scene_optimize with optimizeCameras=true.
  const root = mkdtempSync(join(tmpdir(), "p2-comp-opt-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const refBuf = makeStructuredPng(120, 72);
    const refPath = join(root, "ref.png");
    writeFileSync(refPath, refBuf);

    let capturedCode = "";
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        if (code.includes("CompositionOptimizer")) capturedCode = code;
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        for (const m of code.matchAll(/filepath\s*=\s*("([^"]+\.png)"|'([^']+\.png)')/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, refBuf);
        }
        for (const m of code.matchAll(/"output":\s*"([^"]+\.png)"/g)) {
          writeFileSync(m[1]!, refBuf);
        }
        return {
          objectCount: 2,
          objects: [],
          camera: "Reference Camera 1",
          nodeBounds: { castle: { objectCount: 1 } },
          ...(code.includes("CompositionOptimizer")
            ? {
                compositionOptimization: {
                  mode: "composition",
                  beforeLoss: 0.72,
                  afterLoss: 0.21,
                  evaluations: 84,
                  acceptedMoves: 14,
                  cameras: [{ reference: "reference", camera: "Reference Camera 1", before: { lens: 36 }, after: { lens: 24 } }],
                  visualVerificationRequired: true,
                },
              }
            : {}),
        };
      },
    };
    const fakeDepth: DepthEstimator = {
      name: "mock-depth",
      async estimate(): Promise<DepthMap> {
        const vals = new Float32Array(60 * 36);
        for (let y = 0; y < 36; y++) for (let x = 0; x < 60; x++) vals[y * 60 + x] = y / 35;
        return { width: 60, height: 36, values: vals };
      },
    };

    const store = new SceneStore(root, fakeBlender, fakeDepth);
    const mcp = createMcpServer(store, "http://127.0.0.1:9999");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p2-client", version: "1.0.0" });
    await Promise.all([mcp.connect(st), client.connect(ct)]);

    try {
      const created = await client.callTool({
        name: "scene_create",
        arguments: { prompt: "Reconstruct scene", reference: { local_path: refPath, label: "Main" } },
      });
      const sceneId = (created.structuredContent as { id: string }).id;
      await store.settled();

      const plan: Plan = {
        summary: "Test castle scene",
        steps: ["Build castle"],
        visualThreshold: 80,
        referenceMode: "reconstruction",
        criteria: [{ id: "c1", description: "Match composition", severity: "blocker" }],
        graph: [{ id: "castle", label: "Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle"], description: "Castle", sceneRole: "architecture" }],
        assets: [{ nodeId: "castle", kind: "procedural_architecture", reason: "Castle" }],
        referenceAnchors: [
          { id: "a1", description: "Castle", targetBox: [0.3, 0.2, 0.7, 0.6] },
          { id: "a2", description: "Ground", targetBox: [0, 0.6, 1, 1] },
        ],
        referenceChecks: [
          { id: "chk1", reference: "reference", nodeId: "castle", kind: "silhouette", targetPolygon: [[0.3, 0.6], [0.3, 0.2], [0.7, 0.2], [0.7, 0.6]], tolerance: 0.24 },
        ],
        excludedRegions: [{ reference: "reference", box: [0.0, 0.0, 0.1, 0.1], reason: "Watermark corner" }],
        workflow: {
          stages: [
            { name: "composition", budget: 3, criterionIds: ["c1"] },
            { name: "final", budget: 1, criterionIds: ["c1"] },
          ],
        },
      };
      const planRes = await client.callTool({ name: "scene_plan", arguments: { sceneId, ...plan } });
      assert.equal(planRes.isError, undefined, JSON.stringify(planRes.content));
      const prRes = await client.callTool({
        name: "scene_plan_review",
        arguments: {
          sceneId,
          checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "ok" })),
          referenceEvidence: [{ reference: "reference", observation: "ok" }],
        },
      });
      assert.equal(prRes.isError, undefined, JSON.stringify(prRes.content));

      const optRes = await client.callTool({
        name: "scene_optimize",
        arguments: { sceneId, optimizeCameras: true, passes: 3, lensStepMm: 6 },
      });
      assert.equal(optRes.isError, undefined, JSON.stringify(optRes.content));
      await store.settled();
      assert.ok(capturedCode.includes("CompositionOptimizer"), "Expected Blender script to invoke CompositionOptimizer");
      assert.ok(capturedCode.includes("refDepth"), "Expected downsampled cached refDepth passed to optimizer");
      assert.ok(capturedCode.includes("ignoreBoxes"), "Expected excludedRegions passed as ignoreBoxes to optimizer");

      const after = (await client.callTool({ name: "scene_get", arguments: { sceneId, images: "none" } })).structuredContent as any;
      assert.equal(after.summary.compositionOptimization.afterLoss, 0.21);
    } finally {
      await Promise.all([client.close(), mcp.close()]);
    }
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hard gate: perspectiveDiagnosis flags high layerSpreadDelta even when distant mountains inflate renderDepthRatio", () => {
  const width = 96;
  const height = 54;
  const refValues = new Float32Array(width * height);
  const capDepths = new Array<number>(width * height).fill(0);
  const capNodes = new Array<number>(width * height).fill(-1);
  let valid = 0;

  // Reference: sky top 25%, distant castle (mid/far), rich near foreground meadow (y=0.65..1.0)
  // Render: distant mountains pushed to 350m (so far/near ratio ~ 7x > 5.5),
  // BUT foreground starts at 48m and castle sits too close at 62m -> huge layer seesaw!
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (ny < 0.25) {
        refValues[idx] = 0.0;
        continue;
      }
      const t = (ny - 0.25) / 0.75;
      // Reference disparity rises sharply in bottom foreground
      refValues[idx] = ny > 0.72 ? 0.65 + 0.35 * ((ny - 0.72) / 0.28) : 0.10 + 0.35 * t;
      // Render: thin distant mountain strip at 350m, bulky castle at 62m, far-away floor at 48m (no near foreground)
      let zMeters: number;
      let nidx: number;
      if (ny < 0.34) {
        zMeters = 350.0;
        nidx = 2;
      } else if (ny < 0.72) {
        zMeters = 62.0;
        nidx = 0;
      } else {
        zMeters = 48.0 - 4.0 * ((ny - 0.72) / 0.28);
        nidx = 1;
      }
      capDepths[idx] = zMeters;
      capNodes[idx] = nidx;
      valid++;
    }
  }

  const compared = compareDepthViews(
    { width, height, values: refValues },
    {
      reference: "reference",
      camera: "Reference Camera 1",
      width,
      height,
      validFraction: Number((valid / (width * height)).toFixed(4)),
      minDepth: 44,
      maxDepth: 350,
      nodeIds: ["castle", "terrain", "mountains"],
      depths: capDepths,
      nodeIndices: capNodes,
    },
    { reference: "reference", estimator: "test-depth" },
  );

  assert.equal(compared.metrics.perspectiveDiagnosis?.status, "compressed_telephoto_or_high_camera", JSON.stringify(compared.metrics.perspectiveDiagnosis));
  assert.ok((compared.metrics.perspectiveDiagnosis?.renderDepthRatio ?? 0) > 5.5, "Expected inflated depth ratio > 5.5 from distant mountains");
  assert.ok((compared.metrics.perspectiveDiagnosis?.layerSpreadDelta ?? 0) >= 0.20, "Expected strong positive layerSpreadDelta");
});
