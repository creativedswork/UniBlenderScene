import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  buildDepthDiffPanel,
  compareDepthViews,
  depthCaptureCode,
  type BlenderDepthCaptureData,
  type DepthMap,
} from "../src/service/depth-comparison.js";
import { estimateReferenceDepthCached, type DepthEstimator } from "../src/service/depth-estimator.js";
import { BlenderClient } from "../src/service/blender.js";
import { SceneStore, type Plan } from "../src/service/store.js";
import { createMcpServer } from "../src/service/server.js";

function makeSolidPng(width: number, height: number, rgb: [number, number, number] = [130, 160, 190]): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const ripple = (((x >> 2) + (y >> 2)) & 1) === 0 ? 18 : -18;
      png.data[idx] = Math.max(0, Math.min(255, rgb[0] + (y > height / 2 ? 25 : 0) + ripple));
      png.data[idx + 1] = Math.max(0, Math.min(255, rgb[1] + (x > width / 2 ? 15 : 0) + ripple));
      png.data[idx + 2] = Math.max(0, Math.min(255, rgb[2] + ripple));
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

/**
 * Generates a realistic landscape disparity map (0=sky top, midground castle block, near foreground slope bottom).
 */
function makeLandscapeDepth(width: number, height: number): DepthMap {
  const values = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      // Sky above y = 0.30 except central castle silhouette [0.35..0.65, 0.16..0.52].
      const inCastle = nx >= 0.35 && nx <= 0.65 && ny >= 0.16 && ny <= 0.52;
      if (inCastle) {
        values[y * width + x] = 0.45; // Midground castle
      } else if (ny < 0.30) {
        values[y * width + x] = 0.0; // Sky
      } else {
        // Sloping valley floor + foreground hill getting progressively closer toward bottom.
        const t = (ny - 0.30) / 0.70;
        const sideBowl = 0.12 * Math.abs(nx - 0.5) * 2;
        values[y * width + x] = Math.min(1, 0.18 + t * 0.72 + sideBowl * t);
      }
    }
  }
  return { width, height, values };
}

function makeBlenderCaptureFromDisparity(
  width: number,
  height: number,
  options: {
    castleDisparity?: number;
    skyEndY?: number;
    foregroundScale?: number;
    depthScaleMeters?: number;
    invertDepth?: boolean;
  } = {},
): BlenderDepthCaptureData {
  const castleDisp = options.castleDisparity ?? 0.45;
  const skyEndY = options.skyEndY ?? 0.30;
  const fgScale = options.foregroundScale ?? 1.0;
  const depthScaleMeters = options.depthScaleMeters ?? 10.0;
  const depths = new Array<number>(width * height).fill(0);
  const nodeIndices = new Array<number>(width * height).fill(-1);
  const nodeIds = ["castle_complex", "terrain_meadow"];
  let valid = 0;
  let minDepth: number | null = null;
  let maxDepth: number | null = null;

  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const idx = y * width + x;
      const inCastle = nx >= 0.35 && nx <= 0.65 && ny >= 0.16 && ny <= 0.52;
      let disp = 0;
      let nidx = -1;
      if (inCastle) {
        disp = castleDisp;
        nidx = 0;
      } else if (ny >= skyEndY) {
        const t = (ny - skyEndY) / Math.max(0.05, 1 - skyEndY);
        const sideBowl = 0.12 * Math.abs(nx - 0.5) * 2;
        disp = Math.max(0.05, Math.min(1.5, (0.18 + t * 0.72 + sideBowl * t) * fgScale));
        nidx = 1;
      }
      if (options.invertDepth && disp > 0) {
        disp = Math.max(0.05, 1.1 - disp);
      }
      if (disp > 0) {
        const z = Number((depthScaleMeters / disp).toFixed(4));
        depths[idx] = z;
        nodeIndices[idx] = nidx;
        valid++;
        if (minDepth === null || z < minDepth) minDepth = z;
        if (maxDepth === null || z > maxDepth) maxDepth = z;
      }
    }
  }
  return {
    reference: "reference",
    camera: "Reference Camera 1",
    width,
    height,
    overheadView: false,
    validFraction: Number((valid / (width * height)).toFixed(4)),
    minDepth,
    maxDepth,
    nodeIds,
    depths,
    nodeIndices,
  };
}

test("compareDepthViews is affine-invariant, detects severe depth/skyline/node mismatch, and renders signed diff heatmap", () => {
  const refDepth = makeLandscapeDepth(96, 64);

  // 1. Exact structure with arbitrary metric scale (35m scale vs 10m scale) -> aligned!
  const alignedCap = makeBlenderCaptureFromDisparity(96, 64, { depthScaleMeters: 35.0 });
  const aligned = compareDepthViews(refDepth, alignedCap, {
    reference: "reference",
    estimator: "test-depth",
  });
  assert.equal(aligned.metrics.isStructuredDepth, true);
  assert.equal(aligned.metrics.severity, "aligned", JSON.stringify(aligned.metrics));
  assert.ok(aligned.metrics.spearmanRho >= 0.98, `Expected high Spearman, got ${aligned.metrics.spearmanRho}`);
  assert.ok(aligned.metrics.mae <= 0.02, `Expected tiny MAE, got ${aligned.metrics.mae}`);
  assert.equal(aligned.metrics.skylineComparable, true);
  assert.ok((aligned.metrics.skylineMae ?? 1) <= 0.03);

  // 2. Severe mismatch: inverted depth + shifted skyline -> severe_mismatch!
  const badCap = makeBlenderCaptureFromDisparity(96, 64, {
    castleDisparity: 0.95,
    skyEndY: 0.56,
    invertDepth: true,
  });
  const severe = compareDepthViews(refDepth, badCap, {
    reference: "reference",
    estimator: "test-depth",
  });
  assert.equal(severe.metrics.severity, "severe_mismatch", JSON.stringify(severe.metrics));
  assert.ok(severe.metrics.spearmanRho < 0.58);
  assert.ok((severe.metrics.skylineMae ?? 0) >= 0.14);
  assert.ok(severe.metrics.topDepthHotspots.length === 3);

  // 3. Localized castle too-close error: castle pushed way too close (0.95 vs 0.45) while terrain aligns.
  const closeCastleCap = makeBlenderCaptureFromDisparity(96, 64, { castleDisparity: 0.95 });
  const closeCastle = compareDepthViews(refDepth, closeCastleCap, {
    reference: "reference",
    estimator: "test-depth",
  });
  const castleDiag = closeCastle.metrics.nodeDiagnostics.find((d) => d.nodeId === "castle_complex");
  assert.ok(castleDiag, "Expected per-node diagnostic for castle_complex");
  assert.equal(castleDiag.status, "too_close", JSON.stringify(castleDiag));
  assert.ok(castleDiag.signedDelta > 0.2);

  // 4. Signed diff heatmap renders 3-panel PNG with red pixels in the too-close castle region.
  const panelPng = buildDepthDiffPanel(closeCastle, 180);
  const parsed = PNG.sync.read(panelPng);
  assert.equal(parsed.width, 180 * 3 + 8 * 4);
  // Sample center of castle in Panel 3 (Right): x ~ 0.5, y ~ 0.34.
  const xMapOff = 8 * 3 + 180 * 2;
  const cx = xMapOff + Math.round(0.5 * 180);
  const cy = 8 + Math.round(0.34 * (parsed.height - 16));
  const idx = (cy * parsed.width + cx) * 4;
  assert.ok(parsed.data[idx]! > 150 && parsed.data[idx]! > parsed.data[idx + 2]! + 80,
    `Expected warm red pixel for too-close castle, got RGB(${parsed.data[idx]}, ${parsed.data[idx + 1]}, ${parsed.data[idx + 2]})`);

  // 5. Flat / unstructured reference depth does not trigger false mismatch.
  const flatDepth: DepthMap = { width: 48, height: 32, values: new Float32Array(48 * 32).fill(0.5) };
  const flatRes = compareDepthViews(flatDepth, badCap, { reference: "reference", estimator: "test-depth" });
  assert.equal(flatRes.metrics.isStructuredDepth, false);
  assert.equal(flatRes.metrics.severity, "aligned");

  // 6. depthCaptureCode embeds runtime script cleanly.
  const pyCode = depthCaptureCode(
    [{ reference: "reference", image: "/tmp/ref.png", render: "/tmp/ren.png", output: "/tmp/out.json" }],
    [],
    "/tmp/current.blend",
  );
  assert.ok(pyCode.includes("scene_depth_capture"));
  assert.ok(pyCode.includes("depthCaptures"));
});

test("estimateReferenceDepthCached caches per-reference depth by content hash and invalidates on change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "depth-cache-"));
  try {
    const imgPath = join(dir, "ref.png");
    const cachePath = join(dir, ".ref-depth-reference.json");
    writeFileSync(imgPath, makeSolidPng(64, 48, [100, 120, 140]));
    let calls = 0;
    const estimator: DepthEstimator = {
      name: "mock-depth-v1",
      async estimate() {
        calls++;
        return makeLandscapeDepth(64, 48);
      },
    };
    const first = await estimateReferenceDepthCached(estimator, imgPath, cachePath);
    assert.ok(first);
    assert.equal(calls, 1);

    const second = await estimateReferenceDepthCached(estimator, imgPath, cachePath);
    assert.ok(second);
    assert.equal(calls, 1, "Second call should hit on-disk cache");

    // Change reference bytes -> hash changes -> recomputes once.
    writeFileSync(imgPath, makeSolidPng(64, 48, [200, 120, 90]));
    const third = await estimateReferenceDepthCached(estimator, imgPath, cachePath);
    assert.ok(third);
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

class DepthFixtureBlender extends BlenderClient {
  nextCapture: BlenderDepthCaptureData;
  renderPng: Buffer;
  constructor(initialCapture: BlenderDepthCaptureData, renderPng: Buffer) {
    super();
    this.nextCapture = initialCapture;
    this.renderPng = renderPng;
  }
  override async execute(code: string) {
    let depthOutputPath: string | undefined;
    for (const line of code.split("\n")) {
      const save = line.match(/save_as_mainfile\(filepath=(".*")\)/);
      if (save) writeFileSync(JSON.parse(save[1]!), "blend");
      const render = line.match(/render\.filepath = (".*")/);
      if (render) writeFileSync(JSON.parse(render[1]!), this.renderPng);
    }
    const depthReqMatch = code.match(/result\["depthCaptures"\] = _depth_capture_mod\.capture\(_depth_json\.loads\((.*)\)\)/);
    if (depthReqMatch) {
      const reqJsonStr = JSON.parse(depthReqMatch[1]!) as string;
      const req = JSON.parse(reqJsonStr) as { views: { reference: string; output: string }[] };
      depthOutputPath = req.views[0]?.output;
      if (depthOutputPath) {
        writeFileSync(depthOutputPath, JSON.stringify(this.nextCapture), "utf8");
      }
    }
    return {
      objects: [
        { name: "Castle_Main", type: "MESH", sceneNodeId: "castle_complex", location: [0, 0, 0], dimensions: [10, 10, 12], materials: [] },
        { name: "Terrain_Meadow", type: "MESH", sceneNodeId: "terrain_meadow", location: [0, 0, -1], dimensions: [80, 80, 12], materials: [] },
      ],
      nodeBounds: {
        castle_complex: { min: [-5, -5, 0], max: [5, 5, 12], objectCount: 1 },
        castle_keep: { min: [-2, -2, 6], max: [2, 2, 12], objectCount: 1 },
        terrain_meadow: { min: [-40, -40, -2], max: [40, 40, 10], objectCount: 1 },
      },
      camera: "Reference Camera 1",
      referenceCaptures: [
        { id: "chk-castle", camera: "Reference Camera 1", samples: [], iou: 0.86, actualBox: [0.35, 0.16, 0.65, 0.52] },
        { id: "chk-terrain", camera: "Reference Camera 1", samples: [], iou: 0.88, actualBox: [0.0, 0.30, 1.0, 1.0] },
      ],
      ...(depthOutputPath
        ? {
            depthCaptures: [
              {
                reference: "reference",
                camera: "Reference Camera 1",
                width: this.nextCapture.width,
                height: this.nextCapture.height,
                overheadView: false,
                depthFile: depthOutputPath,
                validFraction: this.nextCapture.validFraction,
                minDepth: this.nextCapture.minDepth,
                maxDepth: this.nextCapture.maxDepth,
                nodeIds: this.nextCapture.nodeIds,
              },
            ],
          }
        : {}),
    };
  }
}

test("composition depth gate requires images=depth_diff inspection, blocks premature acceptance, and auto-loops until depth aligns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "comp-depth-loop-"));
  const prevRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = dir;
  try {
    const refFile = join(dir, "ref.png");
    const pngBuf = makeSolidPng(96, 64);
    writeFileSync(refFile, pngBuf);

    const refDepth = makeLandscapeDepth(96, 64);
    const badCap1 = makeBlenderCaptureFromDisparity(96, 64, { castleDisparity: 0.98, skyEndY: 0.62, invertDepth: true });
    const partialCap2 = makeBlenderCaptureFromDisparity(96, 64, { castleDisparity: 0.90, skyEndY: 0.52, foregroundScale: 0.55 });
    const goodCap3 = makeBlenderCaptureFromDisparity(96, 64, { depthScaleMeters: 18.0 });

    const blender = new DepthFixtureBlender(badCap1, pngBuf);
    const estimator: DepthEstimator = {
      name: "mock-depth-anything-v2",
      async estimate() {
        return refDepth;
      },
    };
    const store = new SceneStore(join(dir, "runs"), blender, estimator);
    const mcp = createMcpServer(store, "http://127.0.0.1:4412");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverTransport);
    const client = new Client({ name: "depth-loop-test", version: "1.0.0" });
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as CallToolResult;

    const created = await call("scene_create", {
      prompt: "Reconstruct this hilltop castle and meadow scene matching the reference.",
      reference: { local_path: refFile, label: "Primary view" },
    });
    assert.equal(created.isError, undefined, JSON.stringify(created.content));
    const sceneId = (created.structuredContent as { id: string }).id;

    // Wait for create job.
    for (let i = 0; i < 30; i++) {
      const s = (await call("scene_get", { sceneId, images: "none" })).structuredContent as { job?: { status: string } };
      if (!s.job || s.job.status === "done") break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const plan: Plan = {
      summary: "Hilltop castle with meadow valley",
      referenceMode: "reconstruction",
      visualThreshold: 80,
      criteria: [
        { id: "comp_layout", description: "Global composition and 3D depth match reference", severity: "blocker", scope: "global" },
        { id: "final_look", description: "Final look matches reference", severity: "blocker", scope: "global" },
      ],
      steps: ["Blockout and refine composition", "Finalize appearance"],
      graph: [
        { id: "castle_complex", label: "Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle_Main"], description: "Hilltop stone castle", sceneRole: "architecture", status: "built" },
        { id: "castle_keep", label: "Central Keep", kind: "part", parentId: "castle_complex", blenderObjectNames: ["Castle_Keep"], description: "Central keep spire", sceneRole: "architecture", status: "built" },
        { id: "terrain_meadow", label: "Meadow Terrain", kind: "object", parentId: null, blenderObjectNames: ["Terrain_Meadow"], description: "Sloping meadow valley", sceneRole: "terrain", status: "built" },
      ],
      assets: [
        { nodeId: "castle_complex", kind: "procedural_architecture", reason: "Multi-part castle" },
        { nodeId: "castle_keep", kind: "structure", reason: "Castle sub-part" },
        { nodeId: "terrain_meadow", kind: "structure", reason: "Continuous terrain" },
      ],
      referenceInventory: [
        {
          reference: "reference",
          elements: [
            { id: "el-castle", label: "Castle", layer: "midground", targetBox: [0.35, 0.16, 0.65, 0.52], visualTraits: "Stone fortress on hilltop", nodeId: "castle_complex" },
            { id: "el-terrain", label: "Meadow", layer: "foreground", targetBox: [0.0, 0.30, 1.0, 1.0], visualTraits: "Sloping meadow valley", nodeId: "terrain_meadow" },
          ],
        },
      ],
      referenceAnchors: [
        { id: "anc-castle", description: "Castle", targetBox: [0.35, 0.16, 0.65, 0.52] },
        { id: "anc-terrain", description: "Meadow", targetBox: [0.0, 0.30, 1.0, 1.0] },
      ],
      referenceChecks: [
        { id: "chk-castle", kind: "silhouette", reference: "reference", nodeId: "castle_complex", tolerance: 0.25, targetPolygon: [[0.35, 0.16], [0.65, 0.16], [0.65, 0.52], [0.35, 0.52]] },
        { id: "chk-terrain", kind: "silhouette", reference: "reference", nodeId: "terrain_meadow", tolerance: 0.25, targetPolygon: [[0.0, 0.30], [1.0, 0.30], [1.0, 1.0], [0.0, 1.0]] },
      ],
      workflow: {
        stages: [
          { name: "composition", criterionIds: ["comp_layout"], budget: 3 },
          { name: "final", criterionIds: ["final_look"], budget: 1 },
        ],
        compositionApproval: true,
      },
    };

    const planRes = await call("scene_plan", { sceneId, ...plan });
    assert.equal(planRes.isError, undefined, JSON.stringify(planRes.content));
    await call("scene_get", { sceneId, images: "plan_overlay" });
    const planRev = await call("scene_plan_review", {
      sceneId,
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
      referenceEvidence: [{ reference: "reference", observation: "Verified layout" }],
    });
    assert.equal(planRev.isError, undefined, JSON.stringify(planRev.content));

    const waitDone = async () => {
      for (let i = 0; i < 40; i++) {
        const s = (await call("scene_get", { sceneId, images: "none" })).structuredContent as Record<string, any>;
        if (!s.job || s.job.status === "done" || s.job.status === "failed") return s;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("Timed out waiting for job");
    };

    // --- Iteration 1: severe depth mismatch ---
    await call("scene_edit", { sceneId, code: "# iter 1 bad depth" });
    const s1 = await waitDone();
    assert.equal(s1.stage, "review");
    const depth1 = s1.inspection?.summary?.compositionDepthMetrics;
    assert.ok(Array.isArray(depth1) && depth1.length === 1);
    assert.equal(depth1[0].severity, "severe_mismatch");

    // Inspecting alignment alone WITHOUT images="depth_diff" MUST block a passing review!
    await call("scene_get", { sceneId, images: "alignment" });
    const reviewPayload = (iteration: number, inspectionId: string) => ({
      sceneId,
      iteration,
      inspectionId,
      visualScore: 92,
      regressions: [],
      repairable: true,
      nextAction: "Ready for confirmation",
      criteria: [{ id: "comp_layout", passed: true, evidence: "Looks okay to me" }],
      observations: [{ criterionId: "comp_layout", nodeId: "castle_complex", referenceView: "reference", target: "Castle", actual: "Castle", evidence: "Checked", sceneEvidence: "nodeBounds ok" }],
      referenceEvidence: [{ reference: "reference", observation: "Matches silhouette", matches: true }],
      referenceAlignment: [
        { id: "anc-castle", renderBox: [0.35, 0.16, 0.65, 0.52], evidence: "Aligned" },
        { id: "anc-terrain", renderBox: [0.0, 0.30, 1.0, 1.0], evidence: "Aligned" },
      ],
      nodeChecklist: [
        { nodeId: "castle_complex", passed: true, evidence: "Present" },
        { nodeId: "castle_keep", passed: true, evidence: "Present" },
        { nodeId: "terrain_meadow", passed: true, evidence: "Present" },
      ],
    });

    const blindReview = await call("scene_review", reviewPayload(1, s1.inspection.id));
    assert.equal(blindReview.isError, true, "Must reject passing composition review before images=depth_diff inspection");
    assert.match(JSON.stringify(blindReview.content), /depth_diff/);

    // Now inspect images="depth_diff" -> verify PNG + structured depth metrics returned!
    const depthDiff1 = await call("scene_get", { sceneId, images: "depth_diff" });
    assert.equal(depthDiff1.isError, undefined, JSON.stringify(depthDiff1.content));
    assert.ok(depthDiff1.content.some((c) => c.type === "image" && c.mimeType === "image/png"));
    assert.ok(depthDiff1.content.some((c) => c.type === "text" && c.text.includes("severe_mismatch")));

    // Submit overly optimistic review -> automatic depth gate MUST block confirmation and loop back to edit!
    const rev1 = await call("scene_review", reviewPayload(1, s1.inspection.id));
    assert.equal(rev1.isError, undefined, JSON.stringify(rev1.content));
    const afterRev1 = rev1.structuredContent as Record<string, any>;
    assert.equal(afterRev1.stage, "edit", "Severe depth mismatch must loop back to edit automatically within budget");
    assert.ok(afterRev1.remainingGaps?.includes("composition_depth:reference"), JSON.stringify(afterRev1.remainingGaps));
    assert.match(String(afterRev1.reviewFeedback ?? ""), /Automatic composition depth gate blocked confirmation/);

    // --- Iteration 2: improved depth (still severe_mismatch, lower MAE) -> promotes best & continues edit ---
    blender.nextCapture = partialCap2;
    await call("scene_edit", { sceneId, code: "# iter 2 partial depth repair" });
    const s2 = await waitDone();
    assert.equal(s2.stage, "review");
    await call("scene_get", { sceneId, images: "alignment" });
    await call("scene_get", { sceneId, images: "depth_diff" });
    const rev2 = await call("scene_review", reviewPayload(2, s2.inspection.id));
    assert.equal(rev2.isError, undefined, JSON.stringify(rev2.content));
    const afterRev2 = rev2.structuredContent as Record<string, any>;
    assert.equal(afterRev2.stage, "edit", "Still severe_mismatch with budget left -> stays in edit");
    assert.equal(afterRev2.best?.iteration, 2, "Lower depth MAE must promote iteration 2 as best and reset noImprovement");
    assert.equal(afterRev2.noImprovement, 0);

    // --- Iteration 3: depth aligned -> passes composition and pauses for user confirmation! ---
    blender.nextCapture = goodCap3;
    await call("scene_edit", { sceneId, code: "# iter 3 aligned depth" });
    const s3 = await waitDone();
    assert.equal(s3.stage, "review");
    assert.equal(s3.inspection.summary.compositionDepthMetrics[0].severity, "aligned");
    await call("scene_get", { sceneId, images: "alignment" });
    await call("scene_get", { sceneId, images: "depth_diff" });
    const rev3 = await call("scene_review", reviewPayload(3, s3.inspection.id));
    assert.equal(rev3.isError, undefined, JSON.stringify(rev3.content));
    const afterRev3 = rev3.structuredContent as Record<string, any>;
    assert.equal(afterRev3.stage, "awaiting_review", "Aligned depth + passing checks must reach user confirmation");
    assert.equal(afterRev3.workflowState?.presentation?.purpose, "confirmation");
    assert.equal(afterRev3.best?.compositionDepthMetrics?.[0]?.severity, "aligned");
  } finally {
    if (prevRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = prevRoots;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("composition edit degrades gracefully when depth estimator is unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "comp-depth-fallback-"));
  const prevRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = dir;
  try {
    const refFile = join(dir, "ref.png");
    const pngBuf = makeSolidPng(64, 48);
    writeFileSync(refFile, pngBuf);
    const blender = new DepthFixtureBlender(makeBlenderCaptureFromDisparity(64, 48), pngBuf);
    const unavailable: DepthEstimator = {
      name: "disabled",
      async estimate() {
        return null;
      },
    };
    const store = new SceneStore(join(dir, "runs"), blender, unavailable);
    const scene = store.create("Reconstruct this reference scene", { local_path: refFile, label: "Primary" });
    for (let i = 0; i < 30 && (!scene.job || ["queued", "running"].includes(scene.job.status)); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    store.plan(scene.id, {
      summary: "Simple scene",
      referenceMode: "reconstruction",
      visualThreshold: 80,
      criteria: [{ id: "comp", description: "Composition", severity: "blocker", scope: "global" }],
      steps: ["Build"],
      referenceAnchors: [
        { id: "anc1", description: "Castle", targetBox: [0.35, 0.16, 0.65, 0.52] },
        { id: "anc2", description: "Terrain", targetBox: [0.0, 0.30, 1.0, 1.0] },
      ],
      referenceChecks: [
        { id: "chk1", kind: "box", reference: "reference", nodeId: "castle_complex", tolerance: 0.25, targetBox: [0.35, 0.16, 0.65, 0.52] },
      ],
      graph: [{ id: "castle_complex", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Castle_Main"], description: "Terrain", sceneRole: "terrain" }],
      assets: [{ nodeId: "castle_complex", kind: "structure", reason: "Simple" }],
      workflow: { stages: [{ name: "composition", criterionIds: ["comp"], budget: 2 }, { name: "final", criterionIds: ["comp"], budget: 1 }], compositionApproval: true },
    });
    store.reviewGraph(scene.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "ok" })),
      referenceEvidence: [{ reference: "reference", observation: "ok" }],
    });
    store.edit(scene.id, "# build");
    for (let i = 0; i < 40 && ["queued", "running"].includes(store.get(scene.id).job?.status ?? ""); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const after = store.get(scene.id);
    assert.equal(after.stage, "review");
    assert.equal(after.inspection?.summary?.compositionDepthMetrics, undefined);
    assert.match(String(after.inspection?.summary?.compositionDepthNotice ?? ""), /unavailable/);
  } finally {
    if (prevRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = prevRoots;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compareDepthViews adaptive skyline and perceptual disparity preserve distant landmarks behind close foreground", () => {
  const width = 96;
  const height = 64;
  // Simulate an open-world vista: near 9m meadow (disp ~0.85..1.0) compresses distant 150m castle/windmill into 0.04..0.06.
  const refValues = new Float32Array(width * height);
  const depths = new Array<number>(width * height).fill(0);
  const nodeIndices = new Array<number>(width * height).fill(-1);
  const nodeIds = ["windmill", "terrain_meadow"];

  const fillCapture = (windmillDisp: number): BlenderDepthCaptureData => {
    const capDepths = new Array<number>(width * height).fill(0);
    const capNodes = new Array<number>(width * height).fill(-1);
    let valid = 0;
    for (let y = 0; y < height; y++) {
      const ny = y / (height - 1);
      for (let x = 0; x < width; x++) {
        const nx = x / (width - 1);
        const idx = y * width + x;
        const inWindmill = nx >= 0.65 && nx <= 0.82 && ny >= 0.25 && ny <= 0.56;
        let d = 0;
        let nidx = -1;
        if (inWindmill) {
          d = windmillDisp;
          nidx = 0;
        } else if (ny >= 0.56) {
          const t = (ny - 0.56) / 0.44;
          d = 0.08 + t * t * 0.92;
          nidx = 1;
        }
        if (d > 0) {
          capDepths[idx] = Number((10.0 / d).toFixed(4));
          capNodes[idx] = nidx;
          valid++;
        }
      }
    }
    return {
      reference: "reference",
      camera: "Reference Camera 1",
      width,
      height,
      overheadView: false,
      validFraction: Number((valid / (width * height)).toFixed(4)),
      minDepth: 10,
      maxDepth: 250,
      nodeIds,
      depths: capDepths,
      nodeIndices: capNodes,
    };
  };

  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const idx = y * width + x;
      const inWindmill = nx >= 0.65 && nx <= 0.82 && ny >= 0.25 && ny <= 0.56;
      if (inWindmill) {
        refValues[idx] = 0.045; // Compressed below legacy 0.08 sky threshold!
      } else if (ny >= 0.56) {
        const t = (ny - 0.56) / 0.44;
        refValues[idx] = 0.08 + t * t * 0.92;
      } else {
        refValues[idx] = 0.0;
      }
    }
  }
  const refDepth: DepthMap = { width, height, values: refValues };

  // 1. Aligned distant windmill must NOT be swallowed as sky by skyline detector.
  const aligned = compareDepthViews(refDepth, fillCapture(0.045), {
    reference: "reference",
    estimator: "test-depth",
  });
  assert.equal(aligned.metrics.skylineComparable, true);
  assert.ok((aligned.metrics.skylineMae ?? 1) <= 0.03, `Expected adaptive skyline to track distant windmill, got ${aligned.metrics.skylineMae}`);
  assert.equal(aligned.metrics.severity, "aligned", JSON.stringify(aligned.metrics));

  // 2. Distant windmill shifted too close (0.045 -> 0.14) must be caught by perceptual nodeDiagnostics and heatmap.
  const drifted = compareDepthViews(refDepth, fillCapture(0.14), {
    reference: "reference",
    estimator: "test-depth",
  });
  const wmDiag = drifted.metrics.nodeDiagnostics.find((d) => d.nodeId === "windmill");
  assert.ok(wmDiag, "Expected node diagnostic for distant windmill");
  assert.equal(wmDiag.status, "too_close", JSON.stringify(wmDiag));
  const panel = PNG.sync.read(buildDepthDiffPanel(drifted, 180));
  const xMapOff = 8 * 3 + 180 * 2;
  const cx = xMapOff + Math.round(0.73 * 180);
  const cy = 8 + Math.round(0.40 * (panel.height - 16));
  const pIdx = (cy * panel.width + cx) * 4;
  assert.ok(panel.data[pIdx]! > 100 && panel.data[pIdx]! > panel.data[pIdx + 2]! + 50,
    `Expected warm red residual for drifted distant windmill, got RGB(${panel.data[pIdx]}, ${panel.data[pIdx + 1]}, ${panel.data[pIdx + 2]})`);
});
