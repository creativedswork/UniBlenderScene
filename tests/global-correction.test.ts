import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { buildGlobalDiffPanel, compareAppearanceViews } from "../src/service/appearance.js";
import { BlenderClient, factorGuardCode } from "../src/service/blender.js";
import { SceneStore, type Plan, type Review } from "../src/service/store.js";
import { createMcpServer } from "../src/service/server.js";

function makeHighContrastNoirPng(width: number, height: number): Buffer {
  // Pitch-dark shadows + bright saturated neon bands + diagonal high-frequency rain streaks.
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 10, g = 14, b = 22;
      // Bright neon strips (~14% of frame) so mean RGB stays moderate while contrast & highlights are extreme.
      const inLeftNeon = x >= width * 0.14 && x <= width * 0.28 && y >= height * 0.25 && y <= height * 0.72;
      const inRightNeon = x >= width * 0.72 && x <= width * 0.86 && y >= height * 0.25 && y <= height * 0.72;
      const isRainStreak = ((x * 3 + y) % 13 === 0) && (y % 4 !== 0);
      if (inLeftNeon) {
        r = 250; g = 45; b = 215;
      } else if (inRightNeon) {
        r = 45; g = 240; b = 255;
      } else if (isRainStreak) {
        r = 165; g = 195; b = 225;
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

function makeMeanMatchedFlatPng(refBuf: Buffer): Buffer {
  // Compute exact mean RGB of reference and generate a flat, washed, highlight-free image with nearly identical meanLab (dE ~ 0-2).
  const ref = PNG.sync.read(refBuf);
  let sumR = 0, sumG = 0, sumB = 0;
  const total = ref.width * ref.height;
  for (let i = 0; i < ref.data.length; i += 4) {
    sumR += ref.data[i]!;
    sumG += ref.data[i + 1]!;
    sumB += ref.data[i + 2]!;
  }
  const meanR = Math.round(sumR / total);
  const meanG = Math.round(sumG / total);
  const meanB = Math.round(sumB / total);
  const out = new PNG({ width: ref.width, height: ref.height });
  for (let y = 0; y < ref.height; y++) {
    for (let x = 0; x < ref.width; x++) {
      const ripple = (((x >> 3) + (y >> 3)) & 1) === 0 ? 4 : -4;
      const idx = (y * ref.width + x) * 4;
      out.data[idx] = Math.max(0, Math.min(255, meanR + ripple));
      out.data[idx + 1] = Math.max(0, Math.min(255, meanG + ripple));
      out.data[idx + 2] = Math.max(0, Math.min(255, meanB + ripple));
      out.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(out);
}

class RecordingBlender extends BlenderClient {
  nextPng: Buffer;
  codes: string[] = [];
  constructor(initialPng: Buffer) {
    super();
    this.nextPng = initialPng;
  }
  override async execute(code: string) {
    this.codes.push(code);
    for (const line of code.split("\n")) {
      const save = line.match(/save_as_mainfile\(filepath=(".*")\)/);
      if (save) writeFileSync(JSON.parse(save[1]!), "blend");
      const render = line.match(/render\.filepath = (".*")/);
      if (render) writeFileSync(JSON.parse(render[1]!), this.nextPng);
    }
    return { objects: [], camera: "Reference Camera 1" };
  }
}

test("mean-dE deception is caught by contrast, dark-floor, highlight, SSIM and high-freq residual metrics + global_diff heatmap", () => {
  const refBuf = makeHighContrastNoirPng(96, 72);
  const flatBuf = makeMeanMatchedFlatPng(refBuf);
  const refPng = PNG.sync.read(refBuf);
  const flatPng = PNG.sync.read(flatBuf);

  const metrics = compareAppearanceViews(refPng, flatPng, "reference");
  assert.equal(metrics.isStructuredReference, true);
  // Mean deltaE is deceptively tiny because mean RGB was matched verbatim...
  assert.ok(metrics.whole.deltaE < 6, `Expected low mean dE, got ${metrics.whole.deltaE}`);
  // ...yet multi-dimensional residual metrics catch the flat contrast, washed dark floor, missing highlights, low SSIM & missing detail!
  assert.equal(metrics.severity, "severe_mismatch");
  assert.ok((metrics.whole.contrastRatio ?? 1) < 0.55, `Expected low contrastRatio, got ${metrics.whole.contrastRatio}`);
  assert.ok((metrics.whole.deltaLumaP5 ?? 0) >= 20, `Expected washed dark floor dP5, got ${metrics.whole.deltaLumaP5}`);
  assert.ok((metrics.whole.deltaHighlightFrac ?? 0) <= -0.025, `Expected missing highlights, got ${metrics.whole.deltaHighlightFrac}`);
  assert.ok((metrics.patchSsimMean ?? 1) < 0.45, `Expected low patchSsimMean, got ${metrics.patchSsimMean}`);
  assert.equal(metrics.topResidualBoxes?.length, 3);

  const diffBuf = buildGlobalDiffPanel(refPng, flatPng, metrics, 240);
  const diffPng = PNG.sync.read(diffBuf);
  assert.ok(diffPng.width >= 240 * 3 + 32, `Expected 3-column global_diff width, got ${diffPng.width}`);
  assert.ok(diffPng.height >= 180 + 16);
});

test("global_diff MCP evidence, perceptualGaps elastic routing, factorGuardCode elastic lock, materials_base relaxation, and primary_only regression gate", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "global-correction-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const refBuf = makeHighContrastNoirPng(80, 60);
  const flatBuf = makeMeanMatchedFlatPng(refBuf);
  const blender = new RecordingBlender(refBuf);
  const store = new SceneStore(root, blender);
  const scene = store.create("Rebuild rainy cyberpunk street");
  await store.settled();
  writeFileSync(store.path(scene, "reference"), refBuf);
  writeFileSync(store.path(scene, "reference-2"), refBuf);
  scene.reference = { fileId: "ref1", name: "ref1.png", mime: "image/png" };
  scene.references = [
    { fileId: "ref1", name: "ref1.png", mime: "image/png", assetName: "reference" },
    { fileId: "ref2", name: "ref2.png", mime: "image/png", assetName: "reference-2" },
  ];
  scene.orderedReferenceCameras = true;

  const plan: Plan = {
    summary: "Rainy cyberpunk street reconstruction",
    referenceMode: "reconstruction",
    referenceConsistency: "primary_anchored",
    criteria: [
      { id: "c_mat", description: "Base PBR regions", severity: "blocker" },
      { id: "c_global", description: "Global atmosphere and contrast", severity: "blocker", scope: "global" },
    ],
    graph: [
      { id: "street_shell", label: "Street Shell", kind: "object", parentId: null, description: "Main street", blenderObjectNames: ["Street"], sceneRole: "architecture" },
      { id: "rain_fx", label: "Rain Streaks", kind: "object", parentId: null, description: "Falling rain", blenderObjectNames: ["Rain_Streaks"], sceneRole: "volume_effect" },
      { id: "mid_signs", label: "Mid Signs", kind: "object", parentId: null, description: "Secondary signs", blenderObjectNames: ["Mid_Signs"], sceneRole: "detail_dressing" },
    ],
    assets: [
      { nodeId: "street_shell", kind: "procedural_architecture", reason: "Architecture" },
      { nodeId: "rain_fx", kind: "structure", reason: "Volume effect" },
      { nodeId: "mid_signs", kind: "structure", reason: "Detail dressing" },
    ],
    visualObservations: [
      { id: "obs_rain", reference: "reference", dimension: "medium_space", observation: "Visible diagonal rain streaks and street mist", regionBox: [0.05, 0.1, 0.95, 0.95], ownerStage: "geometry", mappedNodeIds: ["rain_fx"] },
    ],
    referenceAnchors: [
      { id: "a1", description: "Street", targetBox: [0, 0.5, 1, 1] },
      { id: "a2", description: "Sky", targetBox: [0, 0, 1, 0.5] },
    ],
    referenceChecks: [
      { id: "chk_1", kind: "box", reference: "reference", nodeId: "street_shell", targetBox: [0.05, 0.1, 0.95, 0.95], tolerance: 0.1 },
      { id: "chk_2", kind: "box", reference: "reference-2", nodeId: "street_shell", targetBox: [0.05, 0.1, 0.95, 0.95], tolerance: 0.1 },
    ],
    appearanceTargets: [
      { id: "at_main", criterionId: "c_global", reference: "reference", targetBox: [0.1, 0.2, 0.9, 0.8], protectedBox: [0.0, 0.0, 1.0, 0.2] },
    ],
    workflow: {
      stages: [
        { name: "composition", criterionIds: ["c_mat"], budget: 1 },
        { name: "materials_base", criterionIds: ["c_mat"], budget: 1 },
        { name: "lighting_base", criterionIds: ["c_global"], budget: 2 },
        { name: "appearance", criterionIds: ["c_global"], budget: 3 },
        { name: "final", criterionIds: ["c_mat", "c_global"], budget: 1 },
      ],
    },
    steps: ["Compose", "Materials", "Lighting", "Appearance", "Final"],
    visualThreshold: 88,
  };
  store.plan(scene.id, plan);
  store.reviewGraph(scene.id, {
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
    referenceEvidence: [
      { reference: "reference", observation: "View 1" },
      { reference: "reference-2", observation: "View 2" },
    ],
  });

  // 1. materials_base passes cleanly at visualScore 82 (within 8-pt relaxation of threshold 88) so uncalibrated lighting doesn't stall materials.
  scene.workflowIndex = 1;
  scene.compositionApproved = true;
  writeFileSync(store.path(scene, "current.blend"), "blend");
  store.edit(scene.id, "pass");
  await store.settled();
  store.recordAppearanceInspection(scene, "sceneRender");
  store.recordAppearanceInspection(scene, "materialDiagnostic");
  const makeObs = (criterionId: string, passed = true) => [{
    criterionId,
    nodeId: "street_shell",
    referenceView: "reference",
    target: "Reference match",
    actual: passed ? "Aligned" : "Needs refinement",
    evidence: "global_diff and render inspected",
    sceneEvidence: "Inventory checked",
    ...(passed ? {} : { reason: "Residual mismatch", correction: "Refine layer", acceptance: "Rerender" }),
  }];
  const matReview: Omit<Review, "alignmentMaxError" | "referenceMeasurements"> = {
    iteration: scene.iteration,
    inspectionId: scene.inspection!.id,
    criteria: [{ id: "c_mat", passed: true, evidence: "PBR materials aligned" }],
    observations: makeObs("c_mat"),
    referenceEvidence: [
      { reference: "reference", observation: "OK", matches: true },
      { reference: "reference-2", observation: "OK", matches: true },
    ],
    visualScore: 82,
    regressions: [],
    repairable: false,
    nextAction: "Advance to lighting_base",
  };
  store.review(scene.id, matReview);
  assert.equal(store.workflowState(scene).phase, "lighting_base");

  // 2. primary_only fast lookdev skips auxiliary camera rendering and prevents advancing until all_views runs.
  blender.codes.length = 0;
  store.edit(scene.id, "pass", { renderScope: "primary_only" });
  await store.settled();
  assert.equal(scene.lastRenderScope, "primary_only");
  assert.ok(!blender.codes.at(-1)!.includes("-reference-2.png"), "primary_only should skip auxiliary camera rendering");

  // Verify MCP images=global_diff returns 3-column heatmap & records globalDiff inspection.
  const server = createMcpServer(store, "http://localhost");
  const client = new Client({ name: "global-diff-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const diffRes = (await client.callTool({
      name: "scene_get",
      arguments: { sceneId: scene.id, images: "global_diff", referenceName: "reference" },
    })) as CallToolResult;
    assert.ok(!diffRes.isError);
    assert.ok(diffRes.content.some((c) => c.type === "image"));
    assert.ok(scene.inspection?.inspectedEvidence?.globalDiff?.includes("reference"));

    // Submitting a passing lighting_base review on primary_only loops back for auxiliary regression instead of advancing!
    store.recordAppearanceInspection(scene, "sceneRender");
    store.recordAppearanceInspection(scene, "materialDiagnostic");
    store.requestAppearanceEvidence(scene.id, scene.inspection!.id, "at_main");
    await store.settled();
    const evId = scene.inspection!.appearanceEvidence![0]!.id;
    store.recordAppearanceEvidenceInspection(scene, scene.inspection!.id, evId);
    store.review(scene.id, {
      iteration: scene.iteration,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c_global", passed: true, evidence: "Primary view passed" }],
      observations: makeObs("c_global"),
      appearanceFindings: [{ targetId: "at_main", evidenceId: evId, targetPassed: true, protectedPassed: true }],
      referenceEvidence: [
        { reference: "reference", observation: "Primary OK", matches: true },
        { reference: "reference-2", observation: "Pending aux", matches: true },
      ],
      visualScore: 92,
      regressions: [],
      repairable: true,
      nextAction: "Run all_views regression",
    });
    assert.equal(store.workflowState(scene).phase, "lighting_base");
    assert.ok(scene.remainingGaps?.includes("auxiliary_regression_required"));

    // 3. Full all_views render + major elastic_detail_medium gap advances into appearance WITH elasticCorrectionActive=true!
    blender.codes.length = 0;
    store.edit(scene.id, "pass", { renderScope: "all_views" });
    await store.settled();
    assert.ok(blender.codes.at(-1)!.includes("-reference-2.png"), "all_views should render auxiliary camera");
    store.recordAppearanceInspection(scene, "sceneRender");
    store.recordAppearanceInspection(scene, "materialDiagnostic");
    store.requestAppearanceEvidence(scene.id, scene.inspection!.id, "at_main");
    await store.settled();
    const evId2 = scene.inspection!.appearanceEvidence![0]!.id;
    store.recordAppearanceEvidenceInspection(scene, scene.inspection!.id, evId2);
    store.review(scene.id, {
      iteration: scene.iteration,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c_global", passed: true, evidence: "Base lighting set" }],
      observations: makeObs("c_global"),
      appearanceFindings: [{ targetId: "at_main", evidenceId: evId2, targetPassed: true, protectedPassed: true }],
      referenceEvidence: [
        { reference: "reference", observation: "OK", matches: true },
        { reference: "reference-2", observation: "OK", matches: true },
      ],
      perceptualGaps: [{
        id: "G1",
        regionBox: [0.1, 0.2, 0.9, 0.8],
        observation: "Missing falling rain streaks and overly regular mid-street signs",
        rootLayer: "elastic_detail_medium",
        severity: "major",
        correction: "Refine rain_fx and mid_signs without moving main architecture",
      }],
      visualScore: 90,
      regressions: [],
      repairable: true,
      nextAction: "Refine elastic rain and dressing layer in appearance",
    });
    assert.equal(store.workflowState(scene).phase, "appearance");
    assert.equal(scene.elasticCorrectionActive, true);

    // Verify elastic edit unlocks volume_effect & detail_dressing in factorGuardCode while keeping architecture frozen!
    blender.codes.length = 0;
    store.edit(scene.id, "pass");
    await store.settled();
    const elasticCode = blender.codes.at(-1)!;
    assert.ok(elasticCode.includes("_scene_elastic_enabled = True"));
    assert.ok(elasticCode.includes('"rain_fx"') && elasticCode.includes('"mid_signs"'));
    assert.ok(!elasticCode.includes('"street_shell"'));
    assert.equal(scene.elasticCorrectionSpent, 1);
    assert.equal(scene.elasticCorrectionActive, false);

    // 4. Verify severe mean-dE-deception render caps score and blocks appearance acceptance!
    blender.nextPng = flatBuf;
    store.recordAppearanceInspection(scene, "sceneRender");
    store.recordAppearanceInspection(scene, "materialDiagnostic");
    store.review(scene.id, {
      iteration: scene.iteration,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c_global", passed: false, evidence: "Trigger one more edit" }],
      observations: makeObs("c_global", false),
      referenceEvidence: [
        { reference: "reference", observation: "Refine", matches: false },
        { reference: "reference-2", observation: "Refine", matches: false },
      ],
      visualScore: 70,
      regressions: [],
      repairable: true,
      nextAction: "Test flat render",
    });
    store.edit(scene.id, "pass");
    await store.settled();
    store.recordAppearanceInspection(scene, "sceneRender");
    store.recordAppearanceInspection(scene, "materialDiagnostic");
    store.requestAppearanceEvidence(scene.id, scene.inspection!.id, "at_main");
    await store.settled();
    const evId3 = scene.inspection!.appearanceEvidence![0]!.id;
    store.recordAppearanceEvidenceInspection(scene, scene.inspection!.id, evId3);
    store.review(scene.id, {
      iteration: scene.iteration,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c_global", passed: true, evidence: "Claims pass despite flat render" }],
      observations: makeObs("c_global"),
      appearanceFindings: [{ targetId: "at_main", evidenceId: evId3, targetPassed: true, protectedPassed: true }],
      referenceEvidence: [
        { reference: "reference", observation: "Claims match", matches: true },
        { reference: "reference-2", observation: "Claims match", matches: true },
      ],
      visualScore: 95,
      regressions: [],
      repairable: true,
      nextAction: "Fix flat contrast",
    });
    assert.equal(store.workflowState(scene).phase, "appearance");
    assert.ok(scene.remainingGaps?.includes("appearance_color:reference"));
    assert.ok(scene.remainingGaps?.includes("visual_score"));
  } finally {
    await client.close();
    await server.close();
  }
});

test("long-term memory visual_checklist recalls on matching scenes, enforces plan.recalledMemoryAudit, and stays silent on unrelated scenes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memory-checklist-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const refBuf = makeHighContrastNoirPng(64, 48);
  const blender = new RecordingBlender(refBuf);
  const store = new SceneStore(root, blender);

  // Seed one verified retrospective lesson on scene 1.
  const s1 = store.create("Rainy cyberpunk neon street");
  await store.settled();
  writeFileSync(store.path(s1, "renders/iteration-1.png"), refBuf);
  const captured = store.library.capture({
    sceneId: s1.id,
    iteration: 1,
    exportVersion: "v1",
    outcome: "completed",
    target: s1.prompt,
    compositionApproved: true,
    remainingGaps: [],
    reviews: [],
    sourceHashes: { blend: "abc" },
  });
  const retro = store.library.record(captured, store.path(s1, "."), {
    requestId: "req-rain-1",
    caseFingerprint: captured.fingerprint,
    acceptedDifferences: [],
    lessons: [{
      title: "Rainy cyberpunk streets need airborne rain streaks and low height fog",
      tags: ["rain", "cyberpunk", "night", "fog"],
      status: "verified",
      problem: "Scene looked dry and fogless despite low mean deltaE",
      cause: "Omitted volume_effect rain geometry and forward-scattering fog in plan",
      repair: "Added volume_effect rain streaks and Anisotropy 0.72 height fog",
      verification: "global_diff confirmed dark floor, highlights, and mist separation",
      applicability: "Rainy nocturnal cyberpunk or neon city street reconstructions",
      limitations: ["Not applicable to dry daylight interiors"],
      evidenceFiles: ["renders/iteration-1.png"],
    }],
  });
  const lessonId = retro.lessons[0]!.id;

  const candidate = store.library.propose({
    key: "rainy-neon-street-checklist",
    kind: "visual_checklist",
    title: "Rainy Neon Street Visual Checklist",
    tags: ["rain", "cyberpunk", "night", "neon", "fog"],
    applicability: "Rainy night cyberpunk streets",
    limitations: ["Only for wet night urban scenes"],
    instructions: "Audit rain streaks and low volumetric fog before locking geometry.",
    sourceLessonIds: [lessonId],
    checklistItems: [{
      dimension: "medium_space",
      check: "Check for airborne rain streaks and forward-scattering street mist",
      defaultStage: "geometry",
      triggerTags: ["rain", "fog", "cyberpunk"],
    }],
  });
  store.validateExperienceSkill(s1.id, candidate.id, candidate.hash, [
    { lessonId, applies: true, passed: true, evidence: "Verified on rainy cyberpunk street" },
  ]);
  const valId = store.get(s1.id).skillValidation!.validationId;
  store.library.activate(candidate.id, valId);

  // Matching scene 2 recalls the checklist and requires plan.recalledMemoryAudit when referenceInventory is present.
  const s2 = store.create("Create a rainy cyberpunk neon alley at night");
  await store.settled();
  writeFileSync(store.path(s2, "reference"), refBuf);
  s2.reference = { fileId: "ref1", name: "ref1.png", mime: "image/png" };
  s2.references = [{ fileId: "ref1", name: "ref1.png", mime: "image/png", assetName: "reference" }];
  const snap2 = store.snapshot(s2, "http://localhost") as { learning: { recalledChecklists?: { skillKey: string }[] } };
  assert.equal(snap2.learning.recalledChecklists?.length, 1);
  assert.equal(snap2.learning.recalledChecklists![0]!.skillKey, "rainy-neon-street-checklist");

  const baseInventoryPlan: Plan = {
    summary: "Rainy alley",
    referenceMode: "reconstruction",
    criteria: [{ id: "c1", description: "Match alley", severity: "blocker" }],
    graph: [
      { id: "alley", label: "Alley", kind: "object", parentId: null, description: "Alley", blenderObjectNames: ["Alley"], sceneRole: "architecture" },
      { id: "alley_roof", label: "Alley Roof", kind: "part", parentId: "alley", description: "Roof", blenderObjectNames: ["Alley_Roof"], sceneRole: "architecture" },
    ],
    assets: [
      { nodeId: "alley", kind: "procedural_architecture", reason: "Architecture" },
      { nodeId: "alley_roof", kind: "procedural_architecture", reason: "Roof part" },
    ],
    referenceAnchors: [
      { id: "a1", description: "Top", targetBox: [0, 0, 1, 0.5] },
      { id: "a2", description: "Bot", targetBox: [0, 0.5, 1, 1] },
    ],
    referenceInventory: [{
      reference: "reference",
      elements: [
        { id: "e1", label: "Alley", layer: "foreground", targetBox: [0.1, 0.1, 0.9, 0.9], visualTraits: "Wet alley", nodeId: "alley" },
        { id: "e2", label: "Roof", layer: "midground", targetBox: [0.2, 0.1, 0.8, 0.25], visualTraits: "Roofline", nodeId: "alley_roof" },
      ],
    }],
    referenceChecks: [
      { id: "chk1", kind: "silhouette", reference: "reference", nodeId: "alley", targetPolygon: [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]], tolerance: 0.25 },
      { id: "chk2", kind: "silhouette", reference: "reference", nodeId: "alley_roof", targetPolygon: [[0.2, 0.1], [0.8, 0.1], [0.8, 0.25], [0.2, 0.25]], tolerance: 0.25 },
    ],
    workflow: {
      stages: [
        { name: "composition", criterionIds: ["c1"], budget: 1 },
        { name: "final", criterionIds: ["c1"], budget: 1 },
      ],
    },
    steps: ["Build"],
    visualThreshold: 85,
  };
  assert.throws(() => store.plan(s2.id, baseInventoryPlan), /recalledMemoryAudit/);

  // Supplying recalledMemoryAudit succeeds cleanly!
  store.plan(s2.id, {
    ...baseInventoryPlan,
    recalledMemoryAudit: [{
      skillKey: "rainy-neon-street-checklist",
      check: "Check for airborne rain streaks and forward-scattering street mist",
      status: "applied",
      reason: "Visible rain streaks and street mist confirmed in reference",
    }],
  });

  // Unrelated scene 3 (sunny indoor bedroom) has zero recall pollution and plans cleanly without recalledMemoryAudit.
  const s3 = store.create("Cozy sunlit wooden bedroom interior");
  await store.settled();
  writeFileSync(store.path(s3, "reference"), refBuf);
  s3.reference = { fileId: "ref1", name: "ref1.png", mime: "image/png" };
  s3.references = [{ fileId: "ref1", name: "ref1.png", mime: "image/png", assetName: "reference" }];
  const snap3 = store.snapshot(s3, "http://localhost") as { learning: { recalledChecklists?: unknown[] } };
  assert.equal(snap3.learning.recalledChecklists, undefined);
  store.plan(s3.id, baseInventoryPlan);

  // Confirm factorGuardCode locks macro geometry while skipping elastic roles only when enabled.
  const [beforeElastic] = factorGuardCode("appearance", true, undefined, undefined, ["rain_fx"], true);
  assert.ok(beforeElastic.includes("_scene_elastic_enabled = True"));
  const [beforeFrozen] = factorGuardCode("appearance", true, undefined, undefined, undefined, false);
  assert.ok(beforeFrozen.includes("_scene_elastic_enabled = False"));
});
