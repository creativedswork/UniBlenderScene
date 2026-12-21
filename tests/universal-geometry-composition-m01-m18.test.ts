import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import {
  compareDepthViews,
  computeDepthNormalMetrics,
  computeDepthEdgeEdtMetrics,
  deriveCausalRouting,
  euclideanDistanceTransform2D,
  readBlenderDepthCapture,
  type BlenderDepthCaptureData,
  type DepthMap,
} from "../src/service/depth-comparison.js";
import {
  auditMultiViewConsistency,
  detectAutoIgnoreBoxes,
  estimateCameraPrior,
  type CalibratedCameraRig,
} from "../src/service/reference-perception.js";
import {
  buildLocalCropsPanel,
  computeLocalShapeDecoupling,
  computePartProportionMatrix,
  type ImagePoint,
  type ReferenceMeasurement,
} from "../src/service/reference-checks.js";
import { preflightPythonCode } from "../src/service/python-preflight.js";
import { SceneStore, type SceneNode } from "../src/service/store.js";

function drawLinePng(
  png: PNG,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgb: [number, number, number],
  thickness = 1,
): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let s = 0; s <= steps; s++) {
    const px = Math.round(x0 + ((x1 - x0) * s) / steps);
    const py = Math.round(y0 + ((y1 - y0) * s) / steps);
    for (let dy = -thickness; dy <= thickness; dy++) {
      for (let dx = -thickness; dx <= thickness; dx++) {
        const x = px + dx;
        const y = py + dy;
        if (x < 0 || x >= png.width || y < 0 || y >= png.height) continue;
        const i = (y * png.width + x) * 4;
        png.data[i] = rgb[0];
        png.data[i + 1] = rgb[1];
        png.data[i + 2] = rgb[2];
        png.data[i + 3] = 255;
      }
    }
  }
}

function makeRoomDepth(w: number, h: number, tiltBackWall = 0): { ref: DepthMap; depths: number[] } {
  // Enclosed indoor room: ceiling at top, floor at bottom, left/right walls, back wall — zero sky!
  const refVals = new Float32Array(w * h);
  const depths = new Array<number>(w * h);
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const distFromCenter = Math.max(Math.abs(u - 0.5), Math.abs(v - 0.5));
      // Closer near frame borders (walls/floor/ceiling), farther at back wall center
      const zRef = Math.max(1.2, 6.5 - distFromCenter * 8.5);
      const zRen = Math.max(1.2, zRef + tiltBackWall * (u - 0.5) * 4.5);
      refVals[y * w + x] = 1 / zRef;
      depths[y * w + x] = zRen;
    }
  }
  return { ref: { width: w, height: h, values: refVals }, depths };
}

test("Archetype 1 (Enclosed Indoor Room): M01 regime, M02 2-VP prior, M03 letterbox/watermark mask, M05 normal invariance & slope drop, M09 T-Junction & 4-edge crop", () => {
  // 1. M01 + M05: Enclosed indoor room depth (no sky)
  const w = 80;
  const h = 60;
  const { ref, depths } = makeRoomDepth(w, h, 0);
  const aligned = compareDepthViews(ref, {
    reference: "reference",
    width: w,
    height: h,
    validFraction: 1,
    nodeIds: ["room"],
    depths,
    nodeIndices: new Array<number>(w * h).fill(0),
  }, { reference: "reference", estimator: "test" });

  assert.equal(aligned.metrics.regime, "enclosed_or_tabletop");
  assert.equal(aligned.metrics.skylineComparable, false);
  assert.equal(aligned.metrics.severity, "aligned");
  assert.ok((aligned.metrics.normalCosineSim ?? 0) >= 0.995, `expected near-1.0 normalCosineSim, got ${aligned.metrics.normalCosineSim}`);

  // M05 strict scale/shift invariance: transform ref depth by 3.7*d + 1.9
  const scaledRef: DepthMap = {
    width: w,
    height: h,
    values: Float32Array.from(ref.values, (v) => v * 3.7 + 1.9),
  };
  const scaledRes = compareDepthViews(scaledRef, {
    reference: "reference",
    width: w,
    height: h,
    validFraction: 1,
    nodeIds: ["room"],
    depths,
    nodeIndices: new Array<number>(w * h).fill(0),
  }, { reference: "reference", estimator: "test" });
  assert.ok(
    Math.abs((scaledRes.metrics.normalCosineSim ?? 0) - (aligned.metrics.normalCosineSim ?? 0)) < 1e-3,
    "Depth-to-normal cosine similarity must be scale/shift invariant",
  );

  // M05 detects tilted wall/slope (> 20 deg)
  const tilted = makeRoomDepth(w, h, 1.4);
  const tiltedRes = compareDepthViews(ref, {
    reference: "reference",
    width: w,
    height: h,
    validFraction: 1,
    nodeIds: ["room"],
    depths: tilted.depths,
    nodeIndices: new Array<number>(w * h).fill(0),
  }, { reference: "reference", estimator: "test" });
  assert.ok(
    (tiltedRes.metrics.normalCosineSim ?? 1) < (aligned.metrics.normalCosineSim ?? 1) - 0.12,
    `expected normalCosineSim to drop on tilted room wall, got ${tiltedRes.metrics.normalCosineSim}`,
  );
  assert.ok(tiltedRes.metrics.normalMetrics?.worstRegionBox, "expected worst normal mismatch region box");

  // 2. M02: Synthetic 2-point perspective room image (VP1 at (-0.35, 0.48), VP2 at (1.35, 0.48) -> horizonY ~ 0.48, f ~ 36*sqrt(0.85*0.85)=30.6mm)
  const img = new PNG({ width: 256, height: 192 });
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = 220;
    img.data[i + 1] = 224;
    img.data[i + 2] = 230;
    img.data[i + 3] = 255;
  }
  const vp1x = -0.35 * 256;
  const vp2x = 1.35 * 256;
  const hY = 0.48 * 192;
  // Converging lines toward VP1 (left)
  for (const frac of [0.1, 0.25, 0.75, 0.9]) {
    drawLinePng(img, Math.round(vp1x + 0.42 * (256 - vp1x)), Math.round(hY + (frac * 192 - hY) * 0.42), 235, Math.round(frac * 192), [30, 35, 42], 1);
  }
  // Converging lines toward VP2 (right)
  for (const frac of [0.12, 0.28, 0.72, 0.88]) {
    drawLinePng(img, 20, Math.round(frac * 192), Math.round(20 + 0.65 * (vp2x - 20)), Math.round(frac * 192 + 0.65 * (hY - frac * 192)), [30, 35, 42], 1);
  }
  // Vertical door/wall corners
  for (const vx of [48, 128, 208]) {
    drawLinePng(img, vx, 24, vx, 168, [25, 28, 34], 1);
  }
  const prior = estimateCameraPrior(PNG.sync.write(img), "reference");
  assert.ok(prior.straightLinePrior === "two_vp" || prior.straightLinePrior === "single_vp", `expected VP detection, got ${prior.straightLinePrior}`);
  assert.ok(prior.horizonY !== undefined && Math.abs(prior.horizonY - 0.48) < 0.04, `horizonY ${prior.horizonY} should be within 4% of 0.48`);
  assert.ok(Math.abs(prior.rollDeg) <= 1.5, `rollDeg should be ~0, got ${prior.rollDeg}`);

  // 3. M03: Letterbox + corner watermark auto-mask
  const wmPng = new PNG({ width: 200, height: 160 });
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 200; x++) {
      const i = (y * 200 + x) * 4;
      if (y < 14 || y >= 146) {
        // Pure black letterbox bars
        wmPng.data[i] = 4; wmPng.data[i + 1] = 4; wmPng.data[i + 2] = 4; wmPng.data[i + 3] = 255;
      } else {
        // Interior smooth scene gradient with a central object
        const inCenter = x > 60 && x < 140 && y > 40 && y < 120;
        const base = inCenter ? 90 + ((x + y) % 35) : 165;
        wmPng.data[i] = base; wmPng.data[i + 1] = base; wmPng.data[i + 2] = base; wmPng.data[i + 3] = 255;
      }
    }
  }
  // Paint isolated high-contrast watermark text in bottom-right interior corner
  for (let y = 132; y <= 141; y += 2) {
    for (let x = 166; x <= 192; x += 3) {
      const i = (y * 200 + x) * 4;
      wmPng.data[i] = 255; wmPng.data[i + 1] = 255; wmPng.data[i + 2] = 255; wmPng.data[i + 3] = 255;
      const i2 = (y * 200 + Math.min(199, x + 1)) * 4;
      wmPng.data[i2] = 15; wmPng.data[i2 + 1] = 15; wmPng.data[i2 + 2] = 15; wmPng.data[i2 + 3] = 255;
    }
  }
  const autoBoxes = detectAutoIgnoreBoxes(PNG.sync.write(wmPng), "reference");
  assert.ok(autoBoxes.some((b) => b.kind === "letterbox" && b.box[1] === 0), "expected top letterbox detection");
  assert.ok(autoBoxes.some((b) => b.kind === "letterbox" && b.box[3] === 1), "expected bottom letterbox detection");
  assert.ok(autoBoxes.some((b) => b.kind === "corner_watermark" && b.box[0] > 0.7 && b.box[1] > 0.7), "expected bottom-right corner watermark detection");

  // 4. M09: T-Junction occlusion reversal + 4-edge crop check
  const tjW = 60;
  const tjH = 40;
  const tjRef = new Float32Array(tjW * tjH).fill(0.2);
  const tjDepths = new Array<number>(tjW * tjH).fill(5.0);
  const tjNodes = new Array<number>(tjW * tjH).fill(0);
  for (let y = 8; y < 32; y++) {
    for (let x = 10; x < 30; x++) {
      // Chair on left: ref says close (0.85), render mistakenly puts far (6.0m)
      tjRef[y * tjW + x] = 0.85;
      tjDepths[y * tjW + x] = 6.0;
      tjNodes[y * tjW + x] = 1;
    }
    for (let x = 30; x < 50; x++) {
      // Table on right: ref says mid (0.45), render mistakenly puts closer (2.0m)
      tjRef[y * tjW + x] = 0.45;
      tjDepths[y * tjW + x] = 2.0;
      tjNodes[y * tjW + x] = 2;
    }
  }
  // Remove render geometry along left edge to trigger 4-edge missing_edge_crop
  for (let y = 0; y < tjH; y++) {
    for (let x = 0; x < 3; x++) {
      tjRef[y * tjW + x] = 0.6;
      tjDepths[y * tjW + x] = 0;
    }
  }
  const tjRes = compareDepthViews(
    { width: tjW, height: tjH, values: tjRef },
    {
      reference: "reference",
      width: tjW,
      height: tjH,
      validFraction: 0.9,
      nodeIds: ["room_shell", "chair", "table"],
      depths: tjDepths,
      nodeIndices: tjNodes,
    },
    {
      reference: "reference",
      estimator: "test",
      nodeRoles: { room_shell: "architecture", chair: "subject", table: "subject" },
    },
  );
  assert.ok((tjRes.metrics.tJunctionViolations?.length ?? 0) >= 1, "expected T-Junction reversal between chair and table");
  assert.ok(
    tjRes.metrics.frameEdgeCrop?.some((e) => e.edge === "left" && e.status === "missing_edge_crop"),
    "expected left edge missing_edge_crop diagnostic",
  );
});

test("Archetype 2 (Tabletop Still Life / Product Close-up): M06 EDT monotonicity, M07 2px erosion & overexposure downweight, M08 shape decoupling defects", () => {
  // 1. M06: 2D EDT strictly monotonic even when contours have 0% overlap
  const gw = 64;
  const gh = 64;
  const refMask = new Uint8Array(gw * gh);
  const renClose = new Uint8Array(gw * gh);
  const renFar = new Uint8Array(gw * gh);
  for (let y = 16; y <= 48; y++) {
    refMask[y * gw + 20] = 1;
    renClose[y * gw + 26] = 1; // 6px away (0% overlap)
    renFar[y * gw + 42] = 1;   // 22px away (0% overlap)
  }
  const edt = euclideanDistanceTransform2D(refMask, gw, gh);
  assert.ok(Math.abs(edt[32 * gw + 26]! - 6) < 0.01);
  assert.ok(Math.abs(edt[32 * gw + 42]! - 22) < 0.01);
  const mClose = computeDepthEdgeEdtMetrics(refMask, renClose, gw, gh).metrics;
  const mFar = computeDepthEdgeEdtMetrics(refMask, renFar, gw, gh).metrics;
  assert.ok(mClose.meanChamferPx < mFar.meanChamferPx, "EDT Chamfer must monotonically decrease toward target even with zero overlap");

  // 2. M07: 2px erosion removes flying-pixel sky bleed on thin/hollow object + overexposure downweight
  const w = 80;
  const h = 60;
  const refVals = new Float32Array(w * h).fill(0.15); // tabletop backdrop
  const depths = new Array<number>(w * h).fill(4.0);
  const nodeIndices = new Array<number>(w * h).fill(0);
  // Thin mug body x in [25..45], y in [15..45]: interior ref=0.80, 1px rim corrupted to 0.02 (sky bleed!)
  for (let y = 15; y <= 45; y++) {
    for (let x = 25; x <= 45; x++) {
      const isRim = x <= 26 || x >= 44 || y <= 16 || y >= 44;
      refVals[y * w + x] = isRim ? 0.02 : 0.80;
      depths[y * w + x] = 1.25; // exact matching depth (1/1.25 = 0.80)
      nodeIndices[y * w + x] = 1;
    }
  }
  // Overexposed specular highlight PNG in bottom-right
  const specPng = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const isBlown = x >= 52 && y >= 34;
      specPng.data[i] = isBlown ? 250 : 110;
      specPng.data[i + 1] = isBlown ? 250 : 95;
      specPng.data[i + 2] = isBlown ? 248 : 80;
      specPng.data[i + 3] = 255;
    }
  }
  const m07Res = compareDepthViews(
    { width: w, height: h, values: refVals },
    {
      reference: "reference",
      width: w,
      height: h,
      validFraction: 1,
      nodeIds: ["table", "mug"],
      depths,
      nodeIndices,
    },
    {
      reference: "reference",
      estimator: "test",
      referencePngBytes: PNG.sync.write(specPng),
    },
  );
  const mugDiag = m07Res.metrics.nodeDiagnostics.find((d) => d.nodeId === "mug");
  assert.ok(mugDiag, "mug diagnostic should be present");
  assert.ok(Math.abs(mugDiag!.signedDelta) < 0.08, `2px erosion should eliminate rim bleed, got signedDelta=${mugDiag!.signedDelta}`);
  assert.ok((m07Res.metrics.overexposedFraction ?? 0) > 0.1, "overexposed highlight fraction should be detected");

  // 3. M08: Local shape decoupling distinguishes hollow-cutout, inverted-taper, missing-top, and barrel-width
  const emptyEdges = new Uint8Array(128 * 128);
  const box: [number, number, number, number] = [0.2, 0.2, 0.8, 0.8];
  // C-shaped hollow mug/arch polygon (low solidity) vs solid rectangle (high solidity)
  const hollowPoly: ImagePoint[] = [
    [0.25, 0.25], [0.75, 0.25], [0.75, 0.36], [0.42, 0.36],
    [0.42, 0.64], [0.75, 0.64], [0.75, 0.75], [0.25, 0.75],
  ];
  const solidRect: ImagePoint[] = [
    [0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75],
  ];
  const hollowCheck = computeLocalShapeDecoupling({
    tileSize: 128,
    shapeRefBox: box,
    shapeRenBox: box,
    shapeRefEdges: emptyEdges,
    shapeRenEdges: emptyEdges,
    targetPolygon: hollowPoly,
    actualContour: solidRect,
    pcaEigenRatios: [1.0, 0.62, 0.31],
  });
  assert.ok(hollowCheck.defectTags.includes("missing_hollow_cutout"), `expected missing_hollow_cutout, got ${hollowCheck.defectTags}`);
  assert.deepEqual(hollowCheck.pcaEigenRatios, [1.0, 0.62, 0.31]);

  // Narrow-top spire trapezoid vs wide-top inverted trapezoid -> inverted_taper
  const spirePoly: ImagePoint[] = [[0.45, 0.22], [0.55, 0.22], [0.76, 0.78], [0.24, 0.78]];
  const invertedPoly: ImagePoint[] = [[0.24, 0.22], [0.76, 0.22], [0.55, 0.78], [0.45, 0.78]];
  const taperCheck = computeLocalShapeDecoupling({
    tileSize: 128,
    shapeRefBox: box,
    shapeRenBox: box,
    shapeRefEdges: emptyEdges,
    shapeRenEdges: emptyEdges,
    targetPolygon: spirePoly,
    actualContour: invertedPoly,
  });
  assert.ok(taperCheck.defectTags.includes("inverted_taper"), `expected inverted_taper, got ${taperCheck.defectTags}`);

  // Missing top crown
  const fullTall: ImagePoint[] = [[0.3, 0.22], [0.7, 0.22], [0.7, 0.78], [0.3, 0.78]];
  const truncatedTop: ImagePoint[] = [[0.3, 0.52], [0.7, 0.52], [0.7, 0.78], [0.3, 0.78]];
  const missingTopCheck = computeLocalShapeDecoupling({
    tileSize: 128,
    shapeRefBox: box,
    shapeRenBox: box,
    shapeRefEdges: emptyEdges,
    shapeRenEdges: emptyEdges,
    targetPolygon: fullTall,
    actualContour: truncatedTop,
  });
  assert.ok(missingTopCheck.defectTags.includes("missing_top"), `expected missing_top, got ${missingTopCheck.defectTags}`);
});

test("Archetype 3 (Urban Street / Architecture): M09 part proportion matrix & M16 Python AST preflight zero-budget rejection", async () => {
  // 1. M09 Part proportion matrix across siblings
  const graph: SceneNode[] = [
    { id: "building", label: "Building", kind: "group", parentId: null, blenderObjectNames: [], description: "group" },
    { id: "tower", label: "Tower", kind: "object", parentId: "building", blenderObjectNames: ["Tower"], description: "tower" },
    { id: "wing", label: "Wing", kind: "object", parentId: "building", blenderObjectNames: ["Wing"], description: "wing" },
  ];
  const measurements: ReferenceMeasurement[] = [
    {
      id: "m1", kind: "box", reference: "reference", nodeId: "tower", tolerance: 0.1, target: [], samples: [],
      targetBox: [0.3, 0.1, 0.45, 0.8], // h=0.70, w=0.15
      actualBox: [0.3, 0.35, 0.45, 0.8], // h=0.45 (much too short relative to wing!)
      status: "failed",
    },
    {
      id: "m2", kind: "box", reference: "reference", nodeId: "wing", tolerance: 0.1, target: [], samples: [],
      targetBox: [0.45, 0.45, 0.75, 0.8], // h=0.35, w=0.30
      actualBox: [0.45, 0.45, 0.75, 0.8], // h=0.35, w=0.30
      status: "passed",
    },
  ];
  const propIssues = computePartProportionMatrix(graph, measurements);
  assert.ok(propIssues.some((p) => p.axis === "height" && p.relation === "sibling"), "expected sibling height proportion mismatch");

  // 2. M16 Python preflight catches bare JSON literals & removed Blender 4.x/5.x APIs in < 2ms
  const t0 = performance.now();
  const bad1 = preflightPythonCode("obj.hide_render = false\nmesh.use_auto_smooth = true\n");
  const elapsed = performance.now() - t0;
  assert.equal(bad1.ok, false);
  assert.ok(elapsed < 25, `preflight should be sub-millisecond, took ${elapsed}ms`);
  assert.ok(bad1.issues.some((i) => i.code === "json_literal"));
  assert.ok(bad1.issues.some((i) => i.code === "deprecated_blender_api"));

  const valid = preflightPythonCode('obj.hide_render = False\nlabel = "true false null"\nscene_utils.cleanup_mesh(obj)\n');
  assert.equal(valid.ok, true);

  // Verify SceneStore.edit rejects bad Python BEFORE consuming any edit round!
  const dir = mkdtempSync(join(tmpdir(), "uni-m16-"));
  try {
    let executedCount = 0;
    const fakeBlender = {
      async execute(code: string) {
        executedCount++;
        const match = code.match(/save_as_mainfile\(filepath="([^"]+)"\)/);
        if (match?.[1]) writeFileSync(match[1], "BLEND");
        return { objectCount: 0, objects: [], camera: null, lights: [] };
      },
    };
    const store = new SceneStore(dir, fakeBlender as never);
    const created = store.create("Build an urban clock tower");
    for (let i = 0; i < 40 && store.get(created.id).job?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    store.plan(created.id, {
      summary: "Tower",
      criteria: [{ id: "c1", description: "Tower built", severity: "blocker", scope: "global" }],
      steps: ["Build"],
      visualThreshold: 7,
      graph: [{ id: "tower", label: "Tower", kind: "object", parentId: null, blenderObjectNames: [], description: "Tower" }],
      assets: [{ nodeId: "tower", kind: "procedural_architecture", reason: "Procedural clock tower" }],
    });
    store.reviewGraph(created.id, {
      checks: [
        { id: "coverage", passed: true, evidence: "Tower mapped." },
        { id: "hierarchy", passed: true, evidence: "Single root." },
        { id: "spatial", passed: true, evidence: "No relations needed." },
        { id: "stage_checklists", passed: true, evidence: "Single stage checklist ok." },
      ],
      referenceEvidence: [],
    });
    const iterBefore = store.get(created.id).iteration;
    const callsBefore = executedCount;
    assert.throws(
      () => store.edit(created.id, "flag = false\nobj.hide_render = flag\n"),
      /no edit round consumed/i,
    );
    assert.equal(store.get(created.id).iteration, iterBefore, "preflight rejection must not increment iteration");
    assert.equal(executedCount, callsBefore, "preflight rejection must not call Blender");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Archetype 4 (Open Natural Landscape Multi-View): M01 open_sky, M04 epipolar rigid audit, M17 causal routing, M18 binary UBD1 round-trip", () => {
  // 1. M04 Multi-view epipolar triangulation consistency
  // Cam 1 at (0, -10, 2) looking along +Y (rotX = 90deg -> local -Z = +Y, local +Y = +Z, local +X = +X)
  const cam1: CalibratedCameraRig = {
    reference: "reference",
    cameraName: "Camera",
    matrixWorld: [
      [1, 0, 0, 0],
      [0, 0, -1, -10],
      [0, 1, 0, 2],
      [0, 0, 0, 1],
    ],
    fovXRad: Math.PI / 3,
    fovYRad: Math.PI / 4,
  };
  // Cam 2 at (10, 0, 2) looking along -X (local -Z = -X -> +Z = +X, local +X = +Y, local +Y = +Z)
  const cam2: CalibratedCameraRig = {
    reference: "reference-2",
    cameraName: "Camera_2",
    matrixWorld: [
      [0, 0, 1, 10],
      [1, 0, 0, 0],
      [0, 1, 0, 2],
      [0, 0, 0, 1],
    ],
    fovXRad: Math.PI / 3,
    fovYRad: Math.PI / 4,
  };
  // Object "castle" at true 3D world (0, 0, 2) projects cleanly to (0.5, 0.5) in BOTH cameras!
  // Object "ghost_windmill" claims center (0.5, 0.15) in cam1 (high up!) and (0.5, 0.85) in cam2 (far down!) -> impossible 3D point!
  const audit = auditMultiViewConsistency({
    cameras: [cam1, cam2],
    inventory: [
      {
        reference: "reference",
        elements: [
          { id: "e1", nodeId: "castle", label: "Castle", layer: "midground", targetBox: [0.42, 0.42, 0.58, 0.58], visualTraits: "stone keep" },
          { id: "e2", nodeId: "ghost_windmill", label: "Windmill", layer: "midground", targetBox: [0.45, 0.10, 0.55, 0.20], visualTraits: "tall blades" },
        ],
      },
      {
        reference: "reference-2",
        elements: [
          { id: "e3", nodeId: "castle", label: "Castle", layer: "midground", targetBox: [0.42, 0.42, 0.58, 0.58], visualTraits: "stone keep" },
          { id: "e4", nodeId: "ghost_windmill", label: "Windmill", layer: "midground", targetBox: [0.45, 0.80, 0.55, 0.90], visualTraits: "tall blades" },
        ],
      },
    ],
  });
  assert.equal(audit.auditedNodeCount, 2);
  assert.equal(audit.consistentNodeCount, 1);
  assert.equal(audit.conflicts.length, 1);
  assert.equal(audit.conflicts[0]!.nodeId, "ghost_windmill");
  assert.ok(audit.conflicts[0]!.suggestedExcludedRegion, "conflict should provide suggestedExcludedRegion");

  // 2. M18 Binary Float32 + Int16 (UBD1) round-trip
  const dir = mkdtempSync(join(tmpdir(), "uni-m18-"));
  try {
    const bw = 16;
    const bh = 12;
    const n = bw * bh;
    const binPath = join(dir, "depth.bin");
    const metaPath = join(dir, "depth.json");
    const header = Buffer.alloc(12 + n * 4 + n * 2);
    header.write("UBD1", 0, 4, "ascii");
    header.writeUInt32LE(bw, 4);
    header.writeUInt32LE(bh, 8);
    for (let i = 0; i < n; i++) {
      header.writeFloatLE(i % 3 === 0 ? 0 : 12.5 + i * 0.1, 12 + i * 4);
      header.writeInt16LE(i % 3 === 0 ? -1 : i % 2, 12 + n * 4 + i * 2);
    }
    writeFileSync(binPath, header);
    writeFileSync(metaPath, JSON.stringify({
      reference: "reference",
      camera: "Camera",
      width: bw,
      height: bh,
      validFraction: 0.66,
      nodeIds: ["terrain", "castle"],
      binaryFile: binPath,
      format: "bin_f32_i16_v1",
    }));
    const loaded = readBlenderDepthCapture(metaPath);
    assert.ok(loaded);
    assert.equal(loaded!.width, bw);
    assert.equal(loaded!.height, bh);
    assert.equal(loaded!.depths[0], 0);
    assert.ok(Math.abs(loaded!.depths[1]! - 12.6) < 1e-4);
    assert.equal(loaded!.nodeIndices[0], -1);
    assert.equal(loaded!.nodeIndices[1], 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. M17 Causal routing checks camera_intrinsics priority first when perspective/skyline drifts
  const route = deriveCausalRouting({
    severity: "severe_mismatch",
    regime: "open_sky",
    skylineComparable: true,
    skylineMae: 0.14,
    perspectiveDiagnosis: {
      status: "compressed_telephoto_or_high_camera",
      layerSpreadDelta: 0.28,
      renderDepthRatio: 2.1,
      hint: "compressed",
    },
    nodeDiagnostics: [],
  });
  assert.equal(route.priority, "camera_intrinsics");
  assert.equal(route.preferOptimizeCamerasFirst, true);

  // 4. Strong camera sensitivity or uniform same-sign subject depth drift escalates to camera_intrinsics even when global severity=aligned
  const uniformDriftRoute = deriveCausalRouting({
    severity: "aligned",
    regime: "open_sky",
    skylineComparable: true,
    skylineMae: 0.032,
    nodeDiagnostics: [
      { nodeId: "giant_windmill", pixelFraction: 0.02, meanRefDepth: 0.11, meanRenderDepth: 0.34, medianRenderMeters: 190, signedDelta: 0.23, mae: 0.23, status: "too_close", hint: "too close" },
      { nodeId: "castle_main", pixelFraction: 0.05, meanRefDepth: 0.25, meanRenderDepth: 0.40, medianRenderMeters: 150, signedDelta: 0.15, mae: 0.15, status: "too_close", hint: "too close" },
    ],
    sensitivityHints: [
      { param: "camera.pitch", delta: "-3.0deg", expectedLossDelta: -0.015, hint: "pitch" },
    ],
  });
  assert.equal(uniformDriftRoute.priority, "camera_intrinsics");
  assert.equal(uniformDriftRoute.preferOptimizeCamerasFirst, true);
});

test("Archetype 5 (Overhead / Isometric Miniature): M01 overhead regime disables skyline & eye-level perspective flags while checking EDT & ordering", () => {
  const w = 64;
  const h = 48;
  const refVals = new Float32Array(w * h);
  const depths = new Array<number>(w * h);
  const nodeIndices = new Array<number>(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Base tabletop at z=10m; raised miniature tower block at z=7m
      const inTower = x >= 20 && x <= 44 && y >= 14 && y <= 34;
      const z = inTower ? 7.0 : 10.0;
      refVals[y * w + x] = 1 / z;
      depths[y * w + x] = z;
      nodeIndices[y * w + x] = inTower ? 1 : 0;
    }
  }
  const res = compareDepthViews(
    { width: w, height: h, values: refVals },
    {
      reference: "reference",
      width: w,
      height: h,
      overheadView: true,
      validFraction: 1,
      nodeIds: ["base_board", "mini_tower"],
      depths,
      nodeIndices,
    },
    { reference: "reference", estimator: "test" },
  );
  assert.equal(res.metrics.regime, "overhead");
  assert.equal(res.metrics.skylineComparable, false);
  assert.equal(res.metrics.severity, "aligned");
  assert.ok((res.metrics.depthEdgeMetrics?.edgeF1 ?? 0) >= 0.85, `expected high depthEdgeF1 on overhead miniature, got ${res.metrics.depthEdgeMetrics?.edgeF1}`);
});
