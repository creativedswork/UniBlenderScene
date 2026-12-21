import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  buildContourDiffPanel,
  buildLocalCropsPanel,
  computeAlignmentDelta,
  measureReferenceChecks,
  referenceOverlay,
  type ReferenceCapture,
  type ReferenceCheck,
} from "../src/service/reference-checks.js";
import {
  compareDepthViews,
  type BlenderDepthCaptureData,
  type DepthMap,
} from "../src/service/depth-comparison.js";
import { SceneStore } from "../src/service/store.js";
import { createMcpServer } from "../src/service/server.js";
import type { BlenderExecutor } from "../src/service/blender-pool.js";

function drawCastleScenePng(
  width: number,
  height: number,
  options: {
    clay?: boolean;
    shiftX?: number;
    shiftY?: number;
    scale?: number;
    blobShape?: boolean;
  } = {},
): Buffer {
  const png = new PNG({ width, height });
  const sx = options.shiftX ?? 0;
  const sy = options.shiftY ?? 0;
  const sc = options.scale ?? 1.0;
  const cx = 0.5 + sx;
  const cy = 0.45 + sy;

  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const lx = (nx - cx) / sc;
      const ly = (ny - cy) / sc;

      // Sky background vs valley slope vs stylized castle silhouette.
      const valleyY = 0.62 - 0.14 * Math.abs(nx - 0.5) * 2;
      let region: "sky" | "valley" | "castle" = ny >= valleyY ? "valley" : "sky";

      if (options.blobShape) {
        // Completely different round blob silhouette for shape-mismatch test.
        if ((lx / 0.17) ** 2 + (ly / 0.14) ** 2 <= 1) region = "castle";
      } else {
        // Distinct 3-spire castle silhouette: base keep + tall central spire + left/right turrets.
        const inKeep = Math.abs(lx) <= 0.14 && ly >= -0.02 && ly <= 0.14;
        const inCenterSpire = Math.abs(lx) <= 0.045 * Math.max(0.1, (ly + 0.22) / 0.20) && ly >= -0.22 && ly < -0.02;
        const inLeftTurret = Math.abs(lx + 0.10) <= 0.035 && ly >= -0.13 && ly < -0.02;
        const inRightTurret = Math.abs(lx - 0.10) <= 0.035 && ly >= -0.13 && ly < -0.02;
        if (inKeep || inCenterSpire || inLeftTurret || inRightTurret) region = "castle";
      }

      let r = 0, g = 0, b = 0;
      if (options.clay) {
        if (region === "sky") { r = 28; g = 30; b = 34; }
        else if (region === "valley") { r = 105; g = 108; b = 112; }
        else { r = 205; g = 206; b = 210; }
      } else {
        if (region === "sky") { r = 65; g = 140; b = 225; }
        else if (region === "valley") { r = 68; g = 152; b = 74; }
        else { r = 232; g = 212; b = 175; }
      }
      const idx = (y * width + x) * 4;
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

test("P0.1: computeAlignmentDelta and measureReferenceChecks compute 2D->3D shift/scale hints and preserve actualContour", () => {
  const delta = computeAlignmentDelta(
    [0.35, 0.25, 0.65, 0.55],
    [0.42, 0.19, 0.78, 0.55],
    { isOrtho: false, fovXRad: Math.PI / 3, fovYRad: Math.PI / 4, focalMm: 35, subjectDepth: 40 },
  );
  // Actual center is right (+0.10) and higher (-0.03), wider (1.20x) and taller (1.20x).
  assert.ok(delta.du > 0.09, `Expected positive du, got ${delta.du}`);
  assert.ok(delta.dv < -0.02, `Expected negative dv, got ${delta.dv}`);
  assert.equal(delta.widthRatio, 1.2);
  assert.equal(delta.heightRatio, 1.2);
  assert.ok(delta.estScaleFactor < 0.86);
  assert.ok(typeof delta.estShiftRightMeters === "number" && delta.estShiftRightMeters < -3, `Expected negative right shift meters, got ${delta.estShiftRightMeters}`);
  assert.ok(typeof delta.estShiftUpMeters === "number" && delta.estShiftUpMeters < -0.5, `Expected negative up shift meters, got ${delta.estShiftUpMeters}`);
  assert.match(delta.repairHint, /shift left/i);
  assert.match(delta.repairHint, /shift down/i);
  assert.match(delta.repairHint, /shrink/i);

  const checks: ReferenceCheck[] = [
    {
      id: "chk_castle_sil",
      reference: "reference",
      nodeId: "castle_complex",
      kind: "silhouette",
      targetPolygon: [[0.35, 0.25], [0.65, 0.25], [0.65, 0.55], [0.35, 0.55]],
      tolerance: 0.2,
    },
  ];
  const captures: ReferenceCapture[] = [
    {
      id: "chk_castle_sil",
      camera: "Reference Camera 1",
      samples: [],
      iou: 0.62,
      actualBox: [0.42, 0.19, 0.78, 0.55],
      actualContour: [[0.42, 0.55], [0.42, 0.25], [0.60, 0.19], [0.78, 0.25], [0.78, 0.55]],
      cameraProjection: { isOrtho: false, fovXRad: 1.0, fovYRad: 0.75, focalMm: 35, subjectDepth: 40 },
    },
  ];
  const measured = measureReferenceChecks(checks, captures);
  assert.equal(measured[0]!.status, "failed");
  assert.equal(measured[0]!.actualContour?.length, 5);
  assert.ok(measured[0]!.alignmentDelta?.repairHint.includes("shift left"));

  // referenceOverlay draws actualContour and keeps exact image dimensions.
  const refBuf = drawCastleScenePng(160, 120, { clay: false });
  const renBuf = drawCastleScenePng(160, 120, { clay: true, shiftX: 0.1 });
  const overlayPng = PNG.sync.read(referenceOverlay(renBuf, measured, refBuf));
  assert.deepEqual([overlayPng.width, overlayPng.height], [160, 120]);
});

test("P0.2: buildContourDiffPanel separates aligned clay geometry from shifted/scaled silhouettes across color domains", () => {
  const refBuf = drawCastleScenePng(240, 180, { clay: false });
  const alignedClayBuf = drawCastleScenePng(240, 180, { clay: true });
  const shiftedClayBuf = drawCastleScenePng(240, 180, { clay: true, shiftX: 0.12, shiftY: -0.06, scale: 1.2 });

  const aligned = buildContourDiffPanel(alignedClayBuf, refBuf);
  assert.equal(aligned.metrics.isStructured, true);
  assert.equal(aligned.metrics.severity, "aligned", aligned.metrics.summary);
  assert.ok(aligned.metrics.edgeF1 >= 0.85, `Expected high clay-vs-color edgeF1, got ${aligned.metrics.edgeF1}`);
  assert.ok(aligned.metrics.meanChamferPx <= 1.5, `Expected near-zero chamfer, got ${aligned.metrics.meanChamferPx}`);

  const shifted = buildContourDiffPanel(shiftedClayBuf, refBuf, [
    {
      id: "chk_castle",
      reference: "reference",
      nodeId: "castle_complex",
      kind: "box",
      target: [],
      samples: [],
      targetBox: [0.35, 0.22, 0.65, 0.60],
      actualBox: [0.45, 0.14, 0.80, 0.56],
      tolerance: 0.08,
      status: "failed",
      maxError: 0.15,
    },
  ]);
  assert.ok(shifted.metrics.edgeF1 < aligned.metrics.edgeF1 - 0.2,
    `Expected shifted edgeF1 (${shifted.metrics.edgeF1}) << aligned (${aligned.metrics.edgeF1})`);
  assert.ok(shifted.metrics.meanChamferPx > aligned.metrics.meanChamferPx + 2.0,
    `Expected shifted chamfer (${shifted.metrics.meanChamferPx}) > aligned (${aligned.metrics.meanChamferPx})`);
  assert.ok(shifted.metrics.topContourHotspots.length >= 1);
  const diffPng = PNG.sync.read(shifted.png);
  assert.equal(diffPng.width, shifted.metrics.width);
  assert.equal(diffPng.height, shifted.metrics.height);
});

test("P0.3: buildLocalCropsPanel builds 4-column 224px panels that decouple placement drift from geometry shape mismatch", () => {
  const refBuf = drawCastleScenePng(320, 240, { clay: false });
  const targetBox: [number, number, number, number] = [0.36, 0.23, 0.64, 0.59];

  // Case A: Exact same 3-spire castle silhouette, just shifted right + scaled up -> placement_or_scale_drift!
  const poseDriftedBuf = drawCastleScenePng(320, 240, { clay: true, shiftX: 0.11, shiftY: -0.04, scale: 1.18 });
  const poseDriftedActualBox: [number, number, number, number] = [
    0.5 + 0.11 - 0.14 * 1.18,
    0.45 - 0.04 - 0.22 * 1.18,
    0.5 + 0.11 + 0.14 * 1.18,
    0.45 - 0.04 + 0.14 * 1.18,
  ];
  const posePanel = buildLocalCropsPanel(refBuf, poseDriftedBuf, [
    {
      nodeId: "castle_complex",
      label: "Hilltop Castle",
      targetBox,
      actualBox: poseDriftedActualBox,
      status: "failed",
    },
  ]);
  const decodedPose = PNG.sync.read(posePanel.png);
  assert.equal(decodedPose.width, 224 * 4 + 8 * 3, "Expected 4-column 224px crop panel");
  assert.equal(decodedPose.height, 224);
  const poseRow = posePanel.rows[0]!;
  assert.ok(poseRow.shapeEdgeF1 !== undefined && poseRow.poseEdgeF1 !== undefined);
  assert.ok(
    poseRow.shapeEdgeF1 > poseRow.poseEdgeF1 + 0.15,
    `Expected tight-aligned shapeEdgeF1 (${poseRow.shapeEdgeF1}) >> poseEdgeF1 (${poseRow.poseEdgeF1})`,
  );
  assert.equal(poseRow.diagnosis, "placement_or_scale_drift");
  assert.ok(poseRow.alignmentDelta?.repairHint.includes("shift left"));

  // Case B: Round blob instead of 3-spire castle at same center -> geometry_shape_mismatch!
  const blobBuf = drawCastleScenePng(320, 240, { clay: true, blobShape: true });
  const blobActualBox: [number, number, number, number] = [0.33, 0.31, 0.67, 0.59];
  const shapePanel = buildLocalCropsPanel(refBuf, blobBuf, [
    {
      nodeId: "castle_complex",
      label: "Hilltop Castle",
      targetBox,
      actualBox: blobActualBox,
      status: "failed",
    },
  ]);
  const shapeRow = shapePanel.rows[0]!;
  assert.equal(shapeRow.diagnosis, "geometry_shape_mismatch", JSON.stringify(shapeRow));

  // Case C: When isolatedThumbBytes is provided, buildLocalCropsPanel adds Col 5 (1152px wide) compositing the isolated prototype close-up.
  const thumbPng = new PNG({ width: 64, height: 64 });
  for (let y = 16; y < 48; y++) {
    for (let x = 16; x < 48; x++) {
      const idx = (y * 64 + x) * 4;
      thumbPng.data[idx] = 220;
      thumbPng.data[idx + 1] = 215;
      thumbPng.data[idx + 2] = 230;
      thumbPng.data[idx + 3] = 255;
    }
  }
  const isoPanel = buildLocalCropsPanel(refBuf, blobBuf, [
    {
      nodeId: "boulders",
      label: "Hero Boulder",
      targetBox,
      actualBox: blobActualBox,
      status: "failed",
      isolatedThumbBytes: PNG.sync.write(thumbPng),
    },
  ]);
  const isoDecoded = PNG.sync.read(isoPanel.png);
  assert.equal(isoDecoded.width, 224 * 5 + 8 * 4, "5-column panel with isolated Col 5 close-up must be 1152px wide");
  const col4CenterIdx = (112 * isoDecoded.width + ((224 + 8) * 4 + 112)) * 4;
  assert.ok(isoDecoded.data[col4CenterIdx]! > 180, "Col 5 must composite bright isolated prototype pixels over dark background");

  // Geometry-isolated-only mode renders a sharp 2-column (320px) panel: Col 1 Reference | Col 2 Isolated 3D Close-Up.
  const geomOnlyPanel = buildLocalCropsPanel(
    refBuf,
    blobBuf,
    [{
      nodeId: "boulders",
      label: "Hero Boulder",
      targetBox,
      actualBox: blobActualBox,
      status: "failed",
      isolatedThumbBytes: PNG.sync.write(thumbPng),
    }],
    { geometryIsolatedOnly: true },
  );
  const geomOnlyDecoded = PNG.sync.read(geomOnlyPanel.png);
  assert.equal(geomOnlyDecoded.width, 320 * 2 + 8, "Geometry isolated-only panel must be 2 columns of 320px (648px wide)");
  assert.equal(geomOnlyDecoded.height, 320, "Single-row geometry isolated-only panel must be 320px tall");
  const geomCol2CenterIdx = (160 * geomOnlyDecoded.width + (320 + 8 + 160)) * 4;
  assert.ok(geomOnlyDecoded.data[geomCol2CenterIdx]! > 180, "Geometry Col 2 must composite bright isolated 3D pixels");
});

test("P1: compareDepthViews stratifies near/mid/far hotspots so foreground scatter cannot hide midground drift, and reports skylineSegments", () => {
  const width = 96;
  const height = 64;
  const refValues = new Float32Array(width * height);
  const capDepths = new Array<number>(width * height).fill(0);
  const capNodes = new Array<number>(width * height).fill(-1);
  const nodeIds = ["castle_complex", "terrain_meadow", "foreground_flowers"];

  let valid = 0;
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const idx = y * width + x;

      // Reference: central castle [0.38..0.62, 0.24..0.52] at mid disparity 0.18,
      // valley floor below 0.52 ramping to bright near foreground (0.85..1.0) at bottom.
      const inRefCastle = nx >= 0.38 && nx <= 0.62 && ny >= 0.24 && ny <= 0.52;
      if (inRefCastle) {
        refValues[idx] = 0.18;
      } else if (ny >= 0.52) {
        const t = (ny - 0.52) / 0.48;
        refValues[idx] = 0.14 + t * t * 0.86;
      } else {
        refValues[idx] = 0.0;
      }

      // Render:
      // 1) Huge foreground error across ENTIRE bottom row (missing left flowers / huge disparity drop)
      // 2) Central castle pushed way too high (y=0.10 vs 0.24) AND too close (0.45 vs 0.18)!
      const inRenCastle = nx >= 0.36 && nx <= 0.64 && ny >= 0.10 && ny <= 0.52;
      let d = 0;
      let nidx = -1;
      if (inRenCastle) {
        d = 0.45;
        nidx = 0;
      } else if (ny >= 0.84) {
        // Foreground flowers broken across entire bottom strip (huge residual in near layer).
        d = nx < 0.75 ? 0.12 : 0.95;
        nidx = 2;
      } else if (ny >= 0.52) {
        const t = (ny - 0.52) / 0.48;
        d = 0.14 + t * t * 0.86;
        nidx = 1;
      }
      if (d > 0) {
        capDepths[idx] = Number((10.0 / d).toFixed(4));
        capNodes[idx] = nidx;
        valid++;
      }
    }
  }

  const refDepth: DepthMap = { width, height, values: refValues };
  const capture: BlenderDepthCaptureData = {
    reference: "reference",
    camera: "Reference Camera 1",
    width,
    height,
    overheadView: false,
    validFraction: Number((valid / (width * height)).toFixed(4)),
    minDepth: 10.5,
    maxDepth: 85,
    nodeIds,
    depths: capDepths,
    nodeIndices: capNodes,
  };

  const result = compareDepthViews(refDepth, capture, {
    reference: "reference",
    estimator: "test-depth",
  });

  // 1) Layer metrics exist for near + mid/far.
  assert.ok((result.metrics.layerMetrics?.length ?? 0) >= 2, JSON.stringify(result.metrics.layerMetrics));
  const midLayer = result.metrics.layerMetrics?.find((l) => l.layer === "mid");
  assert.ok(midLayer && midLayer.mae > 0.05, `Expected non-trivial mid-layer error, got ${JSON.stringify(midLayer)}`);

  // 2) Stratified hotspot quota: NOT all 3 hotspots may be consumed by near foreground!
  const nonNearHotspots = result.metrics.topDepthHotspots.filter((h) => h.layer !== "near");
  assert.ok(
    nonNearHotspots.length >= 1,
    `Expected at least one mid/far hotspot reserved despite strong foreground error: ${JSON.stringify(result.metrics.topDepthHotspots)}`,
  );

  // 3) Segmented skyline diagnostics explicitly flag center as too_high!
  assert.ok(result.metrics.skylineSegments?.length === 5);
  const centerSky = result.metrics.skylineSegments!.find((s) => s.zone === "center");
  assert.ok(centerSky, "Expected center skyline segment");
  assert.equal(centerSky.status, "too_high", JSON.stringify(centerSky));
  assert.ok(centerSky.deltaY <= -0.10, `Expected negative deltaY for too-high center castle, got ${centerSky.deltaY}`);
  assert.match(centerSky.hint, /TOO HIGH/);
});

test("P0+P1 MCP wiring: alignment returns overlay + dual-color contour diff, local_crops returns 4-col diagnostics, and geometry feedback surfaces deltas", async () => {
  const root = mkdtempSync(join(tmpdir(), "p0p1-mcp-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const refBuf = drawCastleScenePng(160, 120, { clay: false });
    const renBuf = drawCastleScenePng(160, 120, { clay: true, shiftX: 0.10, scale: 1.18 });
    const refPath = join(root, "ref.png");
    writeFileSync(refPath, refBuf);

    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        for (const m of code.matchAll(/filepath\s*=\s*("([^"]+\.png)"|'([^']+\.png)')/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, renBuf);
        }
        for (const m of code.matchAll(/"output":\s*"([^"]+\.png)"/g)) {
          writeFileSync(m[1]!, renBuf);
        }
        return {
          objectCount: 2,
          objects: [],
          camera: "Reference Camera 1",
          nodeBounds: {
            castle_complex: { objectCount: 1 },
            castle_keep: { objectCount: 1 },
          },
          referenceCaptures: [
            {
              id: "chk_castle",
              camera: "Reference Camera 1",
              samples: [],
              iou: 0.58,
              actualPixels: 1800,
              targetPixels: 1500,
              actualBox: [0.43, 0.20, 0.76, 0.62],
              actualContour: [[0.43, 0.62], [0.43, 0.36], [0.60, 0.20], [0.76, 0.36], [0.76, 0.62]],
              cameraProjection: { isOrtho: false, fovXRad: 1.0, fovYRad: 0.75, focalMm: 35, subjectDepth: 40 },
            },
            {
              id: "chk_keep",
              camera: "Reference Camera 1",
              samples: [],
              iou: 0.60,
              actualPixels: 500,
              targetPixels: 420,
              actualBox: [0.52, 0.20, 0.67, 0.45],
              actualContour: [[0.52, 0.45], [0.59, 0.20], [0.67, 0.45], [0.59, 0.45]],
              cameraProjection: { isOrtho: false, fovXRad: 1.0, fovYRad: 0.75, focalMm: 35, subjectDepth: 40 },
            },
          ],
        };
      },
    };

    const store = new SceneStore(root, fakeBlender);
    const mcpServer = createMcpServer(store, "http://127.0.0.1:9999");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0p1-client", version: "1.0.0" });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const created = await client.callTool({
        name: "scene_create",
        arguments: { prompt: "复刻如图场景", reference: { local_path: refPath, label: "Main" } },
      });
      const sceneId = (created.structuredContent as { id: string }).id;
      await store.settled();

      const planRes = await client.callTool({
        name: "scene_plan",
        arguments: {
          sceneId,
          summary: "Hilltop castle reconstruction",
          steps: ["Build castle and align silhouette"],
          referenceConsistency: "primary_anchored",
          graph: [
            { id: "castle_complex", label: "Hilltop Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle_Walls"], description: "Hilltop castle", sceneRole: "architecture" },
            { id: "castle_keep", label: "Central Keep", kind: "part", parentId: "castle_complex", blenderObjectNames: ["Castle_Keep"], description: "Central keep", sceneRole: "architecture" },
          ],
          assets: [
            { nodeId: "castle_complex", kind: "procedural_architecture", reason: "Castle walls" },
            { nodeId: "castle_keep", kind: "procedural_architecture", reason: "Castle keep" },
          ],
          workflow: {
            stages: [
              { name: "geometry", budget: 3, criterionIds: ["c_geom"] },
              { name: "composition", budget: 2, criterionIds: ["c_comp"] },
              { name: "final", budget: 1, criterionIds: ["c_comp"] },
            ],
          },
          criteria: [
            { id: "c_geom", description: "Castle silhouette", severity: "blocker" },
            { id: "c_comp", description: "Global framing", severity: "blocker" },
          ],
          referenceInventory: [
            {
              reference: "reference",
              elements: [
                { id: "e_castle", nodeId: "castle_complex", label: "Hilltop Castle", layer: "midground", targetBox: [0.36, 0.23, 0.64, 0.59], visualTraits: "Three spires and stone keep", distinctIdentity: true },
                { id: "e_keep", nodeId: "castle_keep", label: "Central Keep", layer: "midground", targetBox: [0.44, 0.23, 0.56, 0.45], visualTraits: "Central spire", distinctIdentity: true },
              ],
            },
          ],
          referenceAnchors: [
            { id: "a_castle", description: "Castle silhouette", targetBox: [0.36, 0.23, 0.64, 0.59] },
            { id: "a_valley", description: "Valley framing", targetBox: [0.0, 0.50, 1.0, 1.0] },
          ],
          referenceChecks: [
            {
              id: "chk_castle",
              reference: "reference",
              nodeId: "castle_complex",
              kind: "silhouette",
              targetPolygon: [[0.36, 0.59], [0.36, 0.35], [0.50, 0.23], [0.64, 0.35], [0.64, 0.59]],
              tolerance: 0.2,
            },
            {
              id: "chk_keep",
              reference: "reference",
              nodeId: "castle_keep",
              kind: "silhouette",
              targetPolygon: [[0.44, 0.45], [0.50, 0.23], [0.56, 0.45], [0.50, 0.45]],
              tolerance: 0.2,
            },
          ],
          visualThreshold: 80,
        },
      });
      assert.equal(planRes.isError, undefined, JSON.stringify(planRes.content));
      await client.callTool({ name: "scene_get", arguments: { sceneId, images: "plan_overlay" } });
      const planRevRes = await client.callTool({
        name: "scene_plan_review",
        arguments: {
          sceneId,
          checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "OK" })),
          referenceEvidence: [{ reference: "reference", observation: "Covered" }],
        },
      });
      assert.equal(planRevRes.isError, undefined, JSON.stringify(planRevRes.content));
      const editRes = await client.callTool({ name: "scene_edit", arguments: { sceneId, code: "pass" } });
      assert.equal(editRes.isError, undefined, JSON.stringify(editRes.content));
      await store.settled();
      const state = await client.callTool({ name: "scene_get", arguments: { sceneId, images: "none" } });
      const inspectionId = (state.structuredContent as any).inspection.id as string;

      // 1) images="alignment" returns TWO images: 45/55 annotated overlay + dual-color contour diff, plus 2D->3D hints.
      const alignRes = await client.callTool({ name: "scene_get", arguments: { sceneId, images: "alignment" } });
      const alignContent = alignRes.content as { type: string; text?: string; data?: string }[];
      const alignImages = alignContent.filter((c) => c.type === "image");
      assert.equal(alignImages.length, 2, "images=alignment should return overlay + dual-color contour diff PNG");
      const alignText = alignContent.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
      assert.match(alignText, /shift left/i);
      assert.match(alignText, /Dual-color structural contour diff/i);
      assert.match(alignText, /edgeF1=/);

      // 2) images="local_crops" returns 4-column PNG + poseEdgeF1/shapeEdgeF1/diagnosis!
      const cropsRes = await client.callTool({ name: "scene_get", arguments: { sceneId, images: "local_crops" } });
      const cropsContent = cropsRes.content as { type: string; text?: string; data?: string }[];
      const cropsImg = cropsContent.find((c) => c.type === "image");
      assert.ok(cropsImg?.data);
      assert.equal(PNG.sync.read(Buffer.from(cropsImg.data, "base64")).width, 224 * 4 + 8 * 3);
      const cropsText = cropsContent.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
      assert.match(cropsText, /poseEdgeF1=/);
      assert.match(cropsText, /shapeEdgeF1=/);
      assert.match(cropsText, /diagnosis=/);

      // 3) Failed geometry review keeps feedback focused on geometry nextAction (omitting uncalibrated 2D->3D alignment deltas).
      const revRes = await client.callTool({
        name: "scene_review",
        arguments: {
          sceneId,
          iteration: 1,
          inspectionId,
          criteria: [{ id: "c_geom", passed: false, evidence: "Shifted right and oversized" }],
          nodeChecklist: [
            { nodeId: "castle_complex", passed: false, evidence: "Shifted right", correction: "Move left and shrink" },
            { nodeId: "castle_keep", passed: false, evidence: "Shifted right", correction: "Move left and shrink" },
          ],
          referenceEvidence: [{ reference: "reference", observation: "Shifted right", matches: false }],
          observations: [{ criterionId: "c_geom", nodeId: "castle_complex", referenceView: "reference", target: "Centered", actual: "Shifted", evidence: "local_crops", sceneEvidence: "chk_castle failed", reason: "Shifted right", correction: "Shift castle left and scale down", acceptance: "chk_castle passes IoU" }],
          repairs: ["Shift castle left and scale down"],
          visualScore: 65,
          regressions: [],
          repairable: true,
          nextAction: "Refine castle keep spire geometry",
        },
      });
      assert.equal(revRes.isError, undefined, JSON.stringify(revRes.content));
      const reviewFeedback = (revRes.structuredContent as any).reviewFeedback as string;
      assert.doesNotMatch(reviewFeedback, /2D->3D alignment deltas/);
      assert.match(reviewFeedback, /Refine castle keep spire geometry/);
    } finally {
      await Promise.all([client.close(), mcpServer.close()]);
    }
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});
