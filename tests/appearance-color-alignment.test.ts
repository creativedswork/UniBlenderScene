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
  buildAppearanceEvidence,
  compareAppearanceViews,
  srgbToLab,
} from "../src/service/appearance.js";
import { BlenderClient, materialDiagnosticCode, referenceRendersCode } from "../src/service/blender.js";
import { isDirectReconstructionPrompt, SceneStore, type Plan, type Review } from "../src/service/store.js";
import { createMcpServer } from "../src/service/server.js";

function makeStructuredPng(
  width: number,
  height: number,
  topRgb: [number, number, number],
  midRgb: [number, number, number],
  botRgb: [number, number, number],
  checkerContrast = 18,
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    const base = y < height / 3 ? topRgb : y < (2 * height) / 3 ? midRgb : botRgb;
    for (let x = 0; x < width; x++) {
      const ripple = (((x >> 2) + (y >> 2)) & 1) === 0 ? checkerContrast : -checkerContrast;
      const idx = (y * width + x) * 4;
      png.data[idx] = Math.max(0, Math.min(255, base[0] + ripple));
      png.data[idx + 1] = Math.max(0, Math.min(255, base[1] + ripple));
      png.data[idx + 2] = Math.max(0, Math.min(255, base[2] + ripple));
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

class PngFixtureBlender extends BlenderClient {
  nextRenderPng: Buffer;
  lastCode = "";
  constructor(initialPng: Buffer) {
    super();
    this.nextRenderPng = initialPng;
  }
  override async execute(code: string) {
    this.lastCode = code;
    for (const line of code.split("\n")) {
      const save = line.match(/save_as_mainfile\(filepath=(".*")\)/);
      if (save) writeFileSync(JSON.parse(save[1]!), "blend");
      const render = line.match(/render\.filepath = (".*")/);
      if (render) writeFileSync(JSON.parse(render[1]!), this.nextRenderPng);
    }
    return { objects: [], camera: "Reference Camera 1" };
  }
}

test("compareAppearanceViews and buildAppearanceEvidence detect severe color/tone drift and render swatch bars", () => {
  const refBuf = makeStructuredPng(96, 72, [186, 208, 200], [156, 177, 167], [194, 211, 126], 20);
  const alignedBuf = makeStructuredPng(96, 72, [184, 206, 198], [154, 175, 165], [192, 209, 124], 20);
  const driftedBuf = makeStructuredPng(96, 72, [193, 196, 180], [95, 118, 92], [118, 138, 64], 4);

  const refPng = PNG.sync.read(refBuf);
  const aligned = compareAppearanceViews(refPng, PNG.sync.read(alignedBuf), "reference");
  assert.equal(aligned.isStructuredReference, true);
  assert.equal(aligned.severity, "aligned");
  assert.ok(aligned.gridMeanDeltaE < 2);

  const drifted = compareAppearanceViews(refPng, PNG.sync.read(driftedBuf), "reference");
  assert.equal(drifted.isStructuredReference, true);
  assert.equal(drifted.severity, "severe_mismatch");
  assert.ok(drifted.gridMeanDeltaE >= 15, JSON.stringify(drifted));
  assert.ok(drifted.bands.some((b) => b.band === "bottom_foreground" && b.comparison.detailRatio < 0.5));

  const panel = buildAppearanceEvidence(
    [
      { label: "Reference", image: refPng },
      { label: "Current render", image: PNG.sync.read(driftedBuf) },
    ],
    {
      id: "meadow",
      criterionId: "palette",
      reference: "reference",
      targetBox: [0.05, 0.68, 0.95, 0.98],
      protectedBox: [0.05, 0.02, 0.95, 0.30],
    },
  );
  assert.equal(panel.comparison?.isStructuredReference, true);
  assert.equal(panel.comparison?.target.severity, "severe_mismatch");
  assert.ok(panel.columns[0]!.target.meanLab && panel.columns[0]!.target.meanRgb);

  // Verify the swatch strip at the bottom of tile (col=0, row=0) reflects Reference meadow color.
  const panelImg = PNG.sync.read(panel.png);
  const swatchPixelIdx = ((8 + 180 + 6) * panelImg.width + (8 + 150)) * 4;
  assert.ok(Math.abs(panelImg.data[swatchPixelIdx]! - 194) <= 5);
  assert.ok(Math.abs(panelImg.data[swatchPixelIdx + 1]! - 211) <= 5);
  assert.ok(Math.abs(panelImg.data[swatchPixelIdx + 2]! - 126) <= 5);

  const labWhite = srgbToLab(255, 255, 255);
  assert.ok(Math.abs(labWhite[0] - 100) < 0.2);
});

test("materialDiagnosticCode uses scale-invariant neutral SUN lighting, Standard transform, and Blender 5.x compositing off", () => {
  const diag = materialDiagnosticCode("/tmp/diag.png");
  assert.ok(!diag.includes("100 * _diag_size * _diag_size"), "Must not use overexposed area light formula");
  assert.ok(diag.includes("'SUN'"));
  assert.ok(diag.includes("view_transform = 'Standard'"));
  assert.ok(diag.includes("use_compositing = False"));
  assert.ok(diag.includes("finally:"));

  const defaultAux = referenceRendersCode([{ cameraName: "Cam 2", image: "/tmp/ref2.png", output: "/tmp/out2.png" }]);
  assert.ok(defaultAux.includes("512 / max(_width, _height)"));
  assert.ok(defaultAux.includes("min(_original_samples, 8)"));

  const finalAux = referenceRendersCode(
    [{ cameraName: "Cam 2", image: "/tmp/ref2.png", output: "/tmp/out2.png" }],
    { maxEdge: 960, maxSamples: 32 },
  );
  assert.ok(finalAux.includes("960 / max(_width, _height)"));
  assert.ok(finalAux.includes("min(_original_samples, 32)"));
});

test("direct reconstruction prompts block world mode view-skipping and require appearanceTargets on reference-backed coupled plans", async (t) => {
  assert.equal(isDirectReconstructionPrompt("生成如图所示的场景"), true);
  assert.equal(isDirectReconstructionPrompt("Recreate the scene in this image"), true);
  assert.equal(isDirectReconstructionPrompt("根据参考图建立一个开放世界，把南部草谷拉长，俯瞰视角和第五张图一致"), false);
  assert.equal(isDirectReconstructionPrompt("Build a valley and match the second camera"), false);

  const root = mkdtempSync(join(tmpdir(), "appearance-guards-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const refPng = makeStructuredPng(64, 48, [180, 210, 220], [150, 170, 165], [185, 210, 120], 16);
  const blender = new PngFixtureBlender(refPng);
  const store = new SceneStore(root, blender);
  const scene = store.create("Initial fixture");
  await store.settled();
  scene.prompt = "生成如图所示的场景";
  writeFileSync(store.path(scene, "reference"), refPng);
  writeFileSync(store.path(scene, "reference-2"), refPng);
  scene.reference = { fileId: "ref1", name: "ref1.png", mime: "image/png" };
  scene.references = [
    { fileId: "ref1", name: "ref1.png", mime: "image/png", assetName: "reference" },
    { fileId: "ref2", name: "ref2.png", mime: "image/png", assetName: "reference-2" },
  ];
  scene.orderedReferenceCameras = true;

  const baseCriteria: Plan["criteria"] = [
    { id: "layout", description: "Layout matches", severity: "blocker" },
    { id: "palette", description: "Palette and lighting match", severity: "blocker", scope: "global" },
  ];
  const baseWorkflow: Plan["workflow"] = {
    stages: [
      { name: "geometry", criterionIds: ["layout"], budget: 1 },
      { name: "composition", criterionIds: ["layout"], budget: 1 },
      { name: "materials_base", criterionIds: ["palette"], budget: 1 },
      { name: "lighting_base", criterionIds: ["palette"], budget: 1 },
      { name: "appearance", criterionIds: ["palette"], budget: 2 },
      { name: "final", criterionIds: ["layout", "palette"], budget: 1 },
    ],
  };

  // 1. Direct reconstruction prompt cannot drop reference-2 via referenceMode="world".
  assert.throws(
    () =>
      store.plan(scene.id, {
        summary: "Attempt world mode on direct reconstruction",
        referenceMode: "world",
        layoutCriterionIds: ["layout"],
        requiredReferenceViews: ["reference"],
        criteria: baseCriteria,
        graph: [{ id: "castle", label: "Castle", kind: "object", parentId: null, description: "Castle", blenderObjectNames: ["Castle"] }],
        assets: [{ nodeId: "castle", kind: "procedural_architecture", reason: "Castle" }],
        referenceChecks: [{ id: "c1", kind: "box", reference: "reference", nodeId: "castle", targetBox: [0.2, 0.2, 0.8, 0.6], tolerance: 0.08 }],
        appearanceTargets: [{ id: "t1", criterionId: "palette", reference: "reference", targetBox: [0.2, 0.2, 0.8, 0.6], protectedBox: [0, 0.7, 1, 1] }],
        workflow: baseWorkflow,
        steps: ["Build", "Light"],
        visualThreshold: 85,
      }),
    /referenceMode="reconstruction"/,
  );

  // 2. Reference-backed coupled appearance plan cannot omit appearanceTargets.
  assert.throws(
    () =>
      store.plan(scene.id, {
        summary: "Missing appearance targets",
        referenceMode: "reconstruction",
        referenceConsistency: "primary_anchored",
        criteria: baseCriteria,
        graph: [{ id: "castle", label: "Castle", kind: "object", parentId: null, description: "Castle", blenderObjectNames: ["Castle"] }],
        assets: [{ nodeId: "castle", kind: "procedural_architecture", reason: "Castle" }],
        referenceAnchors: [
          { id: "a1", description: "Castle", targetBox: [0.2, 0.2, 0.8, 0.6] },
          { id: "a2", description: "Ground", targetBox: [0, 0.7, 1, 1] },
        ],
        referenceChecks: [
          { id: "c1", kind: "silhouette", reference: "reference", nodeId: "castle", targetPolygon: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.6], [0.2, 0.6]], tolerance: 0.2 },
          { id: "c2", kind: "box", reference: "reference-2", nodeId: "castle", targetBox: [0.2, 0.2, 0.8, 0.6], tolerance: 0.1 },
        ],
        workflow: baseWorkflow,
        steps: ["Build", "Light"],
        visualThreshold: 85,
      }),
    /require at least one appearanceTarget/,
  );

  // 3. Secondary unreferenced terrain structure (e.g. hallucinated dirt path) is rejected in reconstruction inventory.
  assert.throws(
    () =>
      store.plan(scene.id, {
        summary: "Unreferenced secondary dirt path",
        referenceMode: "reconstruction",
        referenceConsistency: "primary_anchored",
        criteria: baseCriteria,
        graph: [
          { id: "terrain_valley", label: "Valley", kind: "object", parentId: null, description: "Meadow", blenderObjectNames: ["Terrain"], sceneRole: "terrain" },
          { id: "valley_paths", label: "Dirt Path", kind: "object", parentId: null, description: "Hallucinated path", blenderObjectNames: ["Path"], sceneRole: "terrain" },
          { id: "castle", label: "Castle", kind: "object", parentId: null, description: "Castle", blenderObjectNames: ["Castle"], sceneRole: "architecture" },
          { id: "keep", label: "Keep", kind: "part", parentId: "castle", description: "Keep", blenderObjectNames: ["Keep"], sceneRole: "architecture" },
          { id: "windmill", label: "Windmill", kind: "object", parentId: null, description: "Windmill", blenderObjectNames: ["Windmill"], sceneRole: "architecture" },
        ],
        assets: [
          { nodeId: "terrain_valley", kind: "structure", reason: "Valley terrain" },
          { nodeId: "valley_paths", kind: "structure", reason: "Dirt road copied from old experience" },
          { nodeId: "castle", kind: "procedural_architecture", reason: "Castle" },
          { nodeId: "keep", kind: "procedural_architecture", reason: "Keep" },
          { nodeId: "windmill", kind: "procedural_architecture", reason: "Windmill" },
        ],
        referenceAnchors: [
          { id: "a1", description: "Castle", targetBox: [0.2, 0.2, 0.6, 0.6] },
          { id: "a2", description: "Ground", targetBox: [0, 0.7, 1, 1] },
        ],
        referenceInventory: [
          {
            reference: "reference",
            elements: [
              { id: "e_terrain", label: "Meadow", layer: "foreground", targetBox: [0, 0.55, 1, 1], visualTraits: "Green meadow", nodeId: "terrain_valley" },
              { id: "e_castle", label: "Castle", layer: "midground", targetBox: [0.2, 0.2, 0.6, 0.55], visualTraits: "Stone castle", nodeId: "castle" },
              { id: "e_keep", label: "Keep", layer: "midground", targetBox: [0.35, 0.15, 0.5, 0.4], visualTraits: "Spire keep", nodeId: "keep" },
              { id: "e_windmill", label: "Windmill", layer: "midground", targetBox: [0.68, 0.3, 0.85, 0.55], visualTraits: "8-blade windmill", nodeId: "windmill" },
            ],
          },
          {
            reference: "reference-2",
            elements: [
              { id: "e2_castle", label: "Castle", layer: "midground", targetBox: [0.1, 0.15, 0.8, 0.7], visualTraits: "Close castle", nodeId: "castle" },
            ],
          },
        ],
        referenceChecks: [
          { id: "c_terrain", kind: "silhouette", reference: "reference", nodeId: "terrain_valley", targetPolygon: [[0, 0.55], [1, 0.55], [1, 1], [0, 1]], tolerance: 0.3 },
          { id: "c_castle", kind: "silhouette", reference: "reference", nodeId: "castle", targetPolygon: [[0.2, 0.2], [0.6, 0.2], [0.6, 0.55], [0.2, 0.55]], tolerance: 0.25 },
          { id: "c_keep", kind: "silhouette", reference: "reference", nodeId: "keep", targetPolygon: [[0.35, 0.15], [0.5, 0.15], [0.5, 0.4], [0.35, 0.4]], tolerance: 0.25 },
          { id: "c_wind", kind: "silhouette", reference: "reference", nodeId: "windmill", targetPolygon: [[0.68, 0.3], [0.85, 0.3], [0.85, 0.55], [0.68, 0.55]], tolerance: 0.25 },
          { id: "c2_castle", kind: "box", reference: "reference-2", nodeId: "castle", targetBox: [0.1, 0.15, 0.8, 0.7], tolerance: 0.1 },
        ],
        appearanceTargets: [{ id: "t1", criterionId: "palette", reference: "reference", targetBox: [0.2, 0.2, 0.6, 0.55], protectedBox: [0, 0.7, 1, 1] }],
        workflow: baseWorkflow,
        steps: ["Build", "Light"],
        visualThreshold: 85,
      }),
    /valley_paths.*not grounded by any element in referenceInventory/,
  );
});

test("severe color/tone mismatch blocks high-scoring appearance review and scene_appearance_search reports candidate colorMetrics", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "appearance-color-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const refPng = makeStructuredPng(80, 60, [186, 208, 200], [156, 177, 167], [194, 211, 126], 20);
  const badRenderPng = makeStructuredPng(80, 60, [110, 115, 90], [82, 108, 76], [96, 128, 48], 4);
  const goodRenderPng = makeStructuredPng(80, 60, [184, 205, 196], [154, 174, 164], [190, 207, 122], 18);

  const blender = new PngFixtureBlender(badRenderPng);
  const store = new SceneStore(root, blender);
  const scene = store.create("Rebuild this meadow");
  await store.settled();
  writeFileSync(store.path(scene, "reference"), refPng);
  scene.reference = { fileId: "ref1", name: "ref1.png", mime: "image/png" };
  scene.references = [{ fileId: "ref1", name: "ref1.png", mime: "image/png", assetName: "reference" }];

  store.plan(scene.id, {
    summary: "Color alignment test",
    criteria: [{ id: "palette", description: "Match meadow and sky color", severity: "blocker", scope: "global" }],
    graph: [{ id: "meadow", label: "Meadow", kind: "object", parentId: null, description: "Meadow", blenderObjectNames: ["Meadow"], sceneRole: "terrain" }],
    assets: [{ nodeId: "meadow", kind: "structure", reason: "Terrain" }],
    referenceAnchors: [
      { id: "sky", description: "Sky", targetBox: [0, 0, 1, 0.33] },
      { id: "ground", description: "Ground", targetBox: [0, 0.67, 1, 1] },
    ],
    appearanceTargets: [
      { id: "meadow_tone", criterionId: "palette", reference: "reference", targetBox: [0.05, 0.68, 0.95, 0.98], protectedBox: [0.05, 0.02, 0.95, 0.30] },
    ],
    workflow: {
      stages: [
        { name: "composition", criterionIds: ["palette"], budget: 1 },
        { name: "materials_base", criterionIds: ["palette"], budget: 1 },
        { name: "lighting_base", criterionIds: ["palette"], budget: 1 },
        { name: "appearance", criterionIds: ["palette"], budget: 3 },
        { name: "final", criterionIds: ["palette"], budget: 1 },
      ],
    },
    steps: ["Compose", "Lookdev"],
    visualThreshold: 85,
  });
  store.reviewGraph(scene.id, {
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [{ reference: "reference", observation: "Primary view" }],
  });

  // Jump directly into appearance stage after composition approval.
  scene.workflowIndex = 3;
  scene.compositionApproved = true;
  writeFileSync(store.path(scene, "current.blend"), "blend");

  const server = createMcpServer(store, "http://localhost");
  const client = new Client({ name: "color-gate-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);

  try {
    // Verify scene_appearance_search attaches quantitative colorMetrics to candidates.
    store.searchAppearance(scene.id, [
      { mode: "leap", label: "Dark candidate", code: "pass" },
      { mode: "leap", label: "Warm candidate", code: "pass" },
    ]);
    await store.settled(scene.id);
    const searchImages = (await client.callTool({
      name: "scene_get",
      arguments: { sceneId: scene.id, images: "appearance" },
    })) as CallToolResult;
    const searchText = searchImages.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    assert.match(searchText, /grid4x3 mean dE=/);

    // Edit 1: severely mismatched render. Even with visualScore=95 and passed=true, it MUST NOT advance to final!
    store.edit(scene.id, "pass");
    await store.settled(scene.id);
    const renderResp = (await client.callTool({
      name: "scene_get",
      arguments: { sceneId: scene.id, images: "render" },
    })) as CallToolResult;
    const renderText = renderResp.content.find((block): block is { type: "text"; text: string } => block.type === "text")?.text ?? "";
    assert.match(renderText, /severe_mismatch/);
    await client.callTool({ name: "scene_get", arguments: { sceneId: scene.id, images: "material_diagnostic" } });

    store.requestAppearanceEvidence(scene.id, scene.inspection!.id, "meadow_tone");
    await store.settled(scene.id);
    const ev1 = scene.inspection!.appearanceEvidence![0]!;
    assert.equal(ev1.comparison?.target.severity, "severe_mismatch");
    await client.callTool({
      name: "scene_get",
      arguments: { sceneId: scene.id, images: "appearance_evidence", appearanceTargetId: "meadow_tone" },
    });

    const badReview: Omit<Review, "alignmentMaxError" | "referenceMeasurements" | "appearanceEvidence"> = {
      iteration: scene.iteration,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "palette", passed: true, evidence: "Over-optimistic self-review" }],
      observations: [{
        criterionId: "palette", nodeId: "meadow", referenceView: "reference",
        target: "Bright green", actual: "Claimed green", evidence: "PNG", sceneEvidence: "Inventory",
      }],
      referenceEvidence: [{ reference: "reference", observation: "Checked", matches: true }],
      appearanceFindings: [{ targetId: "meadow_tone", evidenceId: ev1.id, targetPassed: true, protectedPassed: true }],
      visualScore: 95,
      regressions: [],
      repairable: true,
      nextAction: "Fix color cast and exposure",
    };
    store.review(scene.id, badReview);
    assert.equal(store.workflowState(scene).phase, "appearance", "Severe color mismatch must block advancing past appearance");
    assert.equal(scene.stage, "edit");
    assert.ok(scene.remainingGaps?.some((gap) => gap.startsWith("appearance_color:")), JSON.stringify(scene.remainingGaps));

    // Edit 2: aligned color render -> passes and advances to final!
    blender.nextRenderPng = goodRenderPng;
    store.edit(scene.id, "pass");
    await store.settled(scene.id);
    await client.callTool({ name: "scene_get", arguments: { sceneId: scene.id, images: "render" } });
    await client.callTool({ name: "scene_get", arguments: { sceneId: scene.id, images: "material_diagnostic" } });
    store.requestAppearanceEvidence(scene.id, scene.inspection!.id, "meadow_tone");
    await store.settled(scene.id);
    const ev2 = scene.inspection!.appearanceEvidence![0]!;
    assert.equal(ev2.comparison?.target.severity, "aligned");
    await client.callTool({
      name: "scene_get",
      arguments: { sceneId: scene.id, images: "appearance_evidence", appearanceTargetId: "meadow_tone" },
    });

    store.review(scene.id, {
      ...badReview,
      iteration: scene.iteration,
      inspectionId: scene.inspection!.id,
      appearanceFindings: [{ targetId: "meadow_tone", evidenceId: ev2.id, targetPassed: true, protectedPassed: true }],
    });
    assert.equal(store.workflowState(scene).phase, "final", "Aligned render should advance to final");

    // Verify scene_continue preserves a reminder of prior appearanceTargets.
    scene.stage = "completed";
    store.continue(scene.id, "Refine sky sunlight");
    assert.match(scene.reviewFeedback ?? "", /meadow_tone/);
  } finally {
    await client.close();
    await server.close();
  }
});
