import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { compareBackpropRegression, extractReferenceColorPrior } from "../src/service/appearance.js";
import { BlenderClient, factorGuardCode } from "../src/service/blender.js";
import { buildAssetPreflightPanel, buildLocalCropsPanel, buildPlanOverlay, buildReferenceGrid, referenceOverlay } from "../src/service/reference-checks.js";
import { SceneStore, type Plan, type Review } from "../src/service/store.js";
import { createMcpServer } from "../src/service/server.js";

function makeStructuredReferencePng(width = 160, height = 120): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Bright cool sky (top), warm dark midground structure (left & center), bright unannotated high-contrast beacon on right.
      let r = 80, g = 140, b = 220;
      if (y >= height * 0.34 && y < height * 0.67) {
        r = 160; g = 110; b = 70;
      } else if (y >= height * 0.67) {
        r = 55; g = 95; b = 50;
      }
      if (x >= width * 0.78 && x <= width * 0.94 && y >= height * 0.35 && y <= height * 0.62) {
        // High-contrast checkerboard to trigger unannotated hotspot detection.
        const bright = ((Math.floor(x / 4) + Math.floor(y / 4)) % 2) === 0;
        r = bright ? 250 : 12;
        g = bright ? 245 : 14;
        b = bright ? 240 : 18;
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

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    png.data[i * 4] = rgb[0];
    png.data[i * 4 + 1] = rgb[1];
    png.data[i * 4 + 2] = rgb[2];
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeFakeGlb(): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, meshes: [{ primitives: [{}] }], nodes: [{ mesh: 0 }] }), "utf8");
  const pad = (4 - (json.length % 4)) % 4;
  const padded = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const totalLen = 12 + 8 + padded.length;
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(0x46546c67, 0); // glTF
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(padded.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16); // JSON
  padded.copy(out, 20);
  return out;
}

class MockClosedLoopBlender extends BlenderClient {
  towerOccluded = false;
  darkRender = false;

  override async execute(code: string): Promise<Record<string, unknown>> {
    // Handle asset preflight 4-view render
    const preflightTiles = [...new Set([...code.matchAll(/"([^"]+(?:front|side|back|iso)\.png)"/g)].map((m) => m[1]!))];
    if (code.includes("PreflightCam") && preflightTiles.length === 4) {
      const tilePng = makeSolidPng(256, 256, [120, 140, 170]);
      for (const path of preflightTiles) writeFileSync(path, tilePng);
      return {
        meshCount: 1,
        polygonCount: 1200,
        dimensions: [1.0, 0.8, 2.0],
        aspectXY: 1.25,
        aspectXZ: 0.5,
        aspectYZ: 0.4,
        tiles: preflightTiles,
      };
    }

    const renderPng = this.darkRender ? makeSolidPng(160, 120, [4, 4, 4]) : makeStructuredReferencePng(160, 120);
    for (const match of code.matchAll(/filepath\s*=\s*"([^"]+\.png)"/g)) {
      writeFileSync(match[1]!, renderPng);
    }
    for (const match of code.matchAll(/"output":\s*"([^"]+\.png)"/g)) {
      writeFileSync(match[1]!, renderPng);
    }
    for (const match of code.matchAll(/save_as_mainfile\(filepath="([^"]+)"\)/g)) {
      writeFileSync(match[1]!, "BLEND_FIXTURE");
    }
    if (code.includes("Review camera")) {
      const reviewPngs = [...code.matchAll(/"([^"]+review-[^"]+\.png)"/g)].map((m) => m[1]!);
      for (const p of reviewPngs) writeFileSync(p, renderPng);
      return { reviewViews: 5 };
    }
    return {
      objects: [
        { name: "Main_Cam", type: "CAMERA", nodeId: null, materials: [] },
        { name: "Hero_Tower", type: "MESH", nodeId: "hero_tower", materials: ["Tower_Mat"] },
        { name: "Ground_Mesh", type: "MESH", nodeId: "ground", materials: ["Ground_Mat"] },
      ],
      nodeBounds: {
        hero_tower: { objectCount: 1, min: [-2, -2, 0], max: [2, 2, 8] },
        ground: { objectCount: 1, min: [-20, -20, -1], max: [20, 20, 0] },
        extra_beacon: { objectCount: 1, min: [5, -1, 0], max: [7, 1, 5] },
      },
      referenceCaptures: [
        {
          id: "chk_tower",
          actualBox: this.towerOccluded ? [0.18, 0.25, 0.48, 0.53] : [0.18, 0.25, 0.48, 0.72],
          iou: 0.86,
          pixelCount: 1200,
          overheadView: false,
          terrainOcclusion: 0.02,
        },
        {
          id: "chk_beacon",
          actualBox: [0.76, 0.34, 0.94, 0.64],
          iou: 0.88,
          pixelCount: 600,
          overheadView: false,
          terrainOcclusion: 0.01,
        },
      ],
    };
  }
}

test("Forward gates: reference_grid, plan_overlay hotspot audit, Sobel edge overlay, paginated local_crops, asset_preflight, and referenceColorPrior", async () => {
  const refBuf = makeStructuredReferencePng(160, 120);
  const gridBuf = buildReferenceGrid(refBuf);
  assert.equal(PNG.sync.read(gridBuf).width, 160);

  const overlay = buildPlanOverlay(refBuf, {
    inventory: [{ nodeId: "hero_tower", label: "Hero Tower", targetBox: [0.18, 0.25, 0.48, 0.72], layer: "midground" }],
    checks: [{ id: "chk_tower", reference: "reference", nodeId: "hero_tower", kind: "box", targetBox: [0.18, 0.25, 0.48, 0.72], tolerance: 0.08 }],
    appearanceTargets: [{ id: "t1", targetBox: [0.2, 0.3, 0.45, 0.65], protectedBox: [0.05, 0.05, 0.6, 0.25] }],
  });
  assert.ok(overlay.coverage.annotatedFrac > 0);
  assert.ok(overlay.coverage.unannotatedHighContrastFrac > 0, "High-contrast right-side beacon must surface as unannotated");
  assert.ok(overlay.coverage.unannotatedHotspots.length >= 1);
  assert.equal(overlay.coverage.legend.length, 1);

  const renderBuf = makeSolidPng(160, 120, [90, 90, 90]);
  const alignBuf = referenceOverlay(renderBuf, [
    { id: "chk_tower", reference: "reference", nodeId: "hero_tower", kind: "box", target: [], samples: [], targetBox: [0.18, 0.25, 0.48, 0.72], actualBox: [0.2, 0.26, 0.47, 0.71], tolerance: 0.08, status: "passed", maxError: 0.02 },
  ], refBuf);
  assert.equal(PNG.sync.read(alignBuf).width, 160);

  // Paginated local_crops for 10 items -> 2 pages (8 + 2)
  const tenItems = Array.from({ length: 10 }, (_, idx) => ({
    nodeId: `node_${idx}`,
    label: `Node ${idx}`,
    targetBox: [0.05 + idx * 0.07, 0.2, 0.14 + idx * 0.07, 0.5] as [number, number, number, number],
    status: "passed" as const,
  }));
  const page0 = buildLocalCropsPanel(refBuf, renderBuf, tenItems, { offset: 0, limit: 8 });
  const page1 = buildLocalCropsPanel(refBuf, renderBuf, tenItems, { offset: 8, limit: 8 });
  assert.equal(page0.totalItems, 10);
  assert.equal(page0.pageCount, 2);
  assert.equal(page0.rows.length, 8);
  assert.equal(page1.rows.length, 2);
  assert.equal(page1.rows[0]!.rowIndex, 9);

  // Asset preflight stitching
  const preflightPanel = buildAssetPreflightPanel(refBuf, [renderBuf, renderBuf, renderBuf, renderBuf]);
  const preflightImg = PNG.sync.read(preflightPanel);
  assert.ok(preflightImg.width > 1000 && preflightImg.height === 224);

  // Reference color prior extraction
  const prior = extractReferenceColorPrior(PNG.sync.read(refBuf), "reference", [
    { id: "t1", criterionId: "c_app", reference: "reference", targetBox: [0.18, 0.35, 0.48, 0.65], protectedBox: [0.05, 0.02, 0.6, 0.28] },
  ]);
  assert.equal(prior.bands.length, 4);
  assert.equal(prior.targets.length, 1);
  assert.match(prior.summary, /reference prior:/);
  assert.equal(prior.bands.find((b) => b.band === "top_sky")?.warmth, "cool");

  // Regression comparator
  const ok = compareBackpropRegression(
    { failedChecksCount: 1, maxErrorRatio: 1.2, gridMeanDeltaE: 14, patchSsimMean: 0.72 },
    { failedChecksCount: 0, maxErrorRatio: 0.7, gridMeanDeltaE: 10, patchSsimMean: 0.80 },
  );
  assert.equal(ok.regressed, false);
  const bad = compareBackpropRegression(
    { failedChecksCount: 0, maxErrorRatio: 0.6, gridMeanDeltaE: 10, patchSsimMean: 0.80 },
    { failedChecksCount: 1, maxErrorRatio: 1.3, gridMeanDeltaE: 20, patchSsimMean: 0.62 },
  );
  assert.equal(bad.regressed, true);
  assert.ok(bad.reasons.length >= 3);
});

test("MCP closed loop: plan_overlay gate, asset_preflight, cross-stage scene_revise (final -> geometry/composition/appearance), allowCameraEdit, hop limit, and scene_plan_patch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ubs-closed-loop-"));
  const prevRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = dir;
  try {
    const refPath = join(dir, "ref.png");
    writeFileSync(refPath, makeStructuredReferencePng(160, 120));

    const blender = new MockClosedLoopBlender();
    const store = new SceneStore(dir, blender);
    const server = createMcpServer(store, "http://127.0.0.1:4199");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "closed-loop-test", version: "1.0.0" });
    await client.connect(ct);

    const call = async (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });

    // 1. Create scene with PNG reference
    const created = await call("scene_create", {
      prompt: "还原参考图中的高塔与地面场景",
      reference: { local_path: refPath },
    });
    assert.equal(created.isError, undefined, JSON.stringify(created.content));
    const sceneId = (created.structuredContent as any).id as string;
    await store.settled();

    // Verify reference_grid works before planning
    const gridRes = await call("scene_get", { sceneId, images: "reference_grid" });
    assert.equal(gridRes.isError, undefined, JSON.stringify(gridRes.content));
    assert.ok((gridRes.content as any[]).some((c) => c.type === "image"));

    // 2. Submit coupled reconstruction plan
    const planRes = await call("scene_plan", {
      sceneId,
      summary: "Tower and ground reconstruction",
      referenceMode: "reconstruction",
      criteria: [
        { id: "c_geom", description: "Tower matches silhouette", severity: "blocker" },
        { id: "c_comp", description: "Camera and tower alignment match", severity: "blocker" },
        { id: "c_mat", description: "Base materials match regions", severity: "major", scope: "global" },
        { id: "c_light", description: "Lighting matches sky/foreground contrast", severity: "major", scope: "global" },
      ],
      graph: [
        { id: "scene_root", label: "Root", kind: "group", parentId: null, blenderObjectNames: [], description: "Root" },
        { id: "hero_tower", label: "Hero Tower", kind: "object", parentId: "scene_root", blenderObjectNames: ["Hero_Tower"], description: "Hero tower", sceneRole: "subject" },
        { id: "ground", label: "Ground", kind: "object", parentId: "scene_root", blenderObjectNames: ["Ground_Mesh"], description: "Ground", sceneRole: "terrain" },
      ],
      relations: [],
      assets: [
        { nodeId: "hero_tower", kind: "object", reason: "Hero tower" },
        { nodeId: "ground", kind: "structure", reason: "Ground mesh" },
      ],
      referenceInventory: [{
        reference: "reference",
        elements: [
          { id: "el_tower", label: "Hero Tower", layer: "midground", targetBox: [0.18, 0.25, 0.48, 0.72], visualTraits: "Warm stone tower", nodeId: "hero_tower", distinctIdentity: true },
        ],
      }],
      referenceAnchors: [
        { id: "anc_tower", description: "Tower", targetBox: [0.18, 0.25, 0.48, 0.72] },
        { id: "anc_ground", description: "Ground", targetBox: [0.0, 0.67, 1.0, 1.0] },
      ],
      referenceChecks: [
        { id: "chk_tower", reference: "reference", nodeId: "hero_tower", kind: "box", targetBox: [0.18, 0.25, 0.48, 0.72], tolerance: 0.08 },
      ],
      appearanceTargets: [
        { id: "t_tower", criterionId: "c_light", reference: "reference", targetBox: [0.18, 0.35, 0.48, 0.65], protectedBox: [0.05, 0.02, 0.6, 0.28] },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c_geom"], budget: 3 },
          { name: "composition", criterionIds: ["c_comp"], budget: 2 },
          { name: "materials_base", criterionIds: ["c_mat"], budget: 2 },
          { name: "lighting_base", criterionIds: ["c_light"], budget: 2 },
          { name: "appearance", criterionIds: ["c_mat", "c_light"], budget: 2 },
          { name: "final", criterionIds: ["c_geom", "c_comp", "c_mat", "c_light"], budget: 2 },
        ],
        compositionApproval: true,
      },
      steps: ["Lock camera & build tower", "Verify composition", "Materials & lighting"],
      visualThreshold: 80,
    });
    assert.equal(planRes.isError, undefined, JSON.stringify(planRes.content));

    // 3. Blind scene_plan_review WITHOUT images="plan_overlay" MUST be blocked!
    const blindPlanRev = await call("scene_plan_review", {
      sceneId,
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Blind OK" })),
      referenceEvidence: [{ reference: "reference", observation: "Blind OK" }],
    });
    assert.equal(blindPlanRev.isError, true);
    assert.match(JSON.stringify(blindPlanRev.content), /plan_overlay/i);

    // Inspect plan_overlay -> unlocks scene_plan_review!
    const planOverlayRes = await call("scene_get", { sceneId, images: "plan_overlay" });
    assert.equal(planOverlayRes.isError, undefined, JSON.stringify(planOverlayRes.content));
    assert.ok((planOverlayRes.content as any[]).some((c) => c.type === "image"));

    const okPlanRev = await call("scene_plan_review", {
      sceneId,
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Verified in plan_overlay" })),
      referenceEvidence: [{ reference: "reference", observation: "Overlay verified" }],
    });
    assert.equal(okPlanRev.isError, undefined, JSON.stringify(okPlanRev.content));

    // 4. Register asset strategy + inspect asset_preflight before assembly
    const sceneDir = join(dir, sceneId);
    mkdirSync(join(sceneDir, "inputs"), { recursive: true });
    const cropPath = join(sceneDir, "inputs", "tower-crop.png");
    const glbPath = join(sceneDir, "inputs", "tower.glb");
    writeFileSync(cropPath, makeSolidPng(64, 64, [160, 110, 70]));
    writeFileSync(glbPath, makeFakeGlb());

    const stratRes = await call("scene_asset_strategy", {
      sceneId,
      nodeId: "hero_tower",
      providers: ["local-provider"],
      provider: "local-provider",
      taskId: "task_tower_1",
      artifactPath: glbPath,
      evidence: "Generated tower GLB",
      referenceCrop: { sourceReference: "reference", cropBox: [0.18, 0.25, 0.48, 0.72], cropPath },
    });
    assert.equal(stratRes.isError, undefined, JSON.stringify(stratRes.content));

    const preflightRes = await call("scene_get", { sceneId, images: "asset_preflight", scopeNodeId: "hero_tower" });
    assert.equal(preflightRes.isError, undefined, JSON.stringify(preflightRes.content));
    assert.ok((preflightRes.content as any[]).some((c) => c.type === "image"));
    assert.match(JSON.stringify(preflightRes.content), /aspectXZ=0\.5/);

    // 5. Fast-forward through geometry -> composition -> materials_base -> lighting_base -> appearance -> final
    const runEdit = async () => {
      const r = await call("scene_edit", { sceneId, code: "pass" });
      assert.equal(r.isError, undefined, JSON.stringify(r.content));
      await store.settled();
      return (await call("scene_get", { sceneId, images: "none" })).structuredContent as any;
    };

    // Geometry
    const gMeta = await runEdit();
    await call("scene_get", { sceneId, images: "local_crops" });
    const gRev = await call("scene_review", {
      sceneId, iteration: gMeta.iteration, inspectionId: gMeta.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "Matches local_crops" },
        { nodeId: "ground", passed: true, evidence: "Matches" },
      ],
      criteria: [{ id: "c_geom", passed: true, evidence: "OK" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
      observations: [{ criterionId: "c_geom", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
      visualScore: 88, regressions: [], repairable: false, nextAction: "Next",
    });
    assert.equal(gRev.isError, undefined, JSON.stringify(gRev.content));

    // Composition
    const cMeta = await runEdit();
    await call("scene_get", { sceneId, images: "alignment" });
    const cRev = await call("scene_review", {
      sceneId, iteration: cMeta.iteration, inspectionId: cMeta.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "Aligned" },
        { nodeId: "ground", passed: true, evidence: "Aligned" },
      ],
      criteria: [{ id: "c_comp", passed: true, evidence: "OK" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
      referenceAlignment: [
        { id: "anc_tower", renderBox: [0.18, 0.25, 0.48, 0.72], evidence: "OK" },
        { id: "anc_ground", renderBox: [0.0, 0.67, 1.0, 1.0], evidence: "OK" },
      ],
      observations: [{ criterionId: "c_comp", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
      visualScore: 90, regressions: [], repairable: false, nextAction: "Confirm",
    });
    assert.equal(cRev.isError, undefined, JSON.stringify(cRev.content));
    await store.settled();
    const approveComp = await call("scene_review_decision", { sceneId, approved: true });
    assert.equal(approveComp.isError, undefined, JSON.stringify(approveComp.content));

    // Materials base — verify referenceColorPriors are exposed automatically!
    const mMeta = await runEdit();
    assert.ok(Array.isArray(mMeta.referenceColorPriors) && mMeta.referenceColorPriors.length >= 1, "referenceColorPriors must be surfaced in materials_base");
    await call("scene_get", { sceneId, images: "material_diagnostic" });
    await call("scene_get", { sceneId, images: "render" });
    const mRev = await call("scene_review", {
      sceneId, iteration: mMeta.iteration, inspectionId: mMeta.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "Base mat OK" },
        { nodeId: "ground", passed: true, evidence: "Base mat OK" },
      ],
      criteria: [{ id: "c_mat", passed: true, evidence: "OK" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
      observations: [{ criterionId: "c_mat", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
      visualScore: 86, regressions: [], repairable: false, nextAction: "Next",
    });
    assert.equal(mRev.isError, undefined, JSON.stringify(mRev.content));

    const reviewAppearanceStage = async (criteriaIds: string[], towerOccluded = false) => {
      const meta = await runEdit();
      const recommendation = meta.workflowState.recommendedBackprop;
      assert.equal(recommendation?.targetPhase, towerOccluded ? "geometry" : undefined);
      if (towerOccluded) {
        assert.deepEqual(recommendation.scopeNodeIds, ["hero_tower"]);
        assert.equal(recommendation.allowCameraEdit, undefined);
        assert.match(recommendation.reason, /chk_tower.*0\.190/);
      }
      await call("scene_get", { sceneId, images: "material_diagnostic" });
      await call("scene_get", { sceneId, images: "render" });
      await call("scene_get", { sceneId, images: "global_diff" });
      const evReq = await call("scene_appearance_evidence", { sceneId, inspectionId: meta.inspection.id, targetId: "t_tower" });
      assert.equal(evReq.isError, undefined, JSON.stringify(evReq.content));
      await store.settled();
      const evMeta = (await call("scene_get", { sceneId, images: "appearance_evidence", appearanceTargetId: "t_tower" })).structuredContent as any;
      const evidenceId = evMeta.inspection.appearanceEvidence[0].id;
      const rev = await call("scene_review", {
        sceneId, iteration: meta.iteration, inspectionId: meta.inspection.id,
        nodeChecklist: [
          towerOccluded
            ? { nodeId: "hero_tower", passed: false, evidence: "Visible tower box is too short", correction: "Expose the lower tower" }
            : { nodeId: "hero_tower", passed: true, evidence: "OK" },
          { nodeId: "ground", passed: true, evidence: "OK" },
        ],
        criteria: criteriaIds.map((id) => ({ id, passed: true, evidence: "OK" })),
        referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
        appearanceFindings: [{ targetId: "t_tower", evidenceId, targetPassed: true, protectedPassed: true }],
        observations: criteriaIds.map((id) => ({ criterionId: id, nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" })),
        visualScore: 88, regressions: [], repairable: false, nextAction: "Next",
      });
      assert.equal(rev.isError, undefined, JSON.stringify(rev.content));
      if (towerOccluded) {
        assert.deepEqual((rev.structuredContent as any).workflowState.recommendedBackprop, recommendation);
      }
    };

    // Lighting base -> Appearance -> Final
    await reviewAppearanceStage(["c_mat", "c_light"]);
    blender.towerOccluded = true;
    await reviewAppearanceStage(["c_mat", "c_light"], true);
    blender.towerOccluded = false;
    await reviewAppearanceStage(["c_mat", "c_light"]);

    // 6. In FINAL: run edit, inspect global_diff, report a macro_geometry blocker gap -> verify workflowState.recommendedBackprop!
    blender.darkRender = true;
    const fMeta = await runEdit();
    blender.darkRender = false;
    assert.equal(fMeta.workflowState.phase, "final");
    assert.equal(fMeta.inspection.summary.appearanceColorMetrics[0].severity, "severe_mismatch");
    assert.equal(fMeta.workflowState.recommendedBackprop, undefined, "Appearance mismatch alone is not geometry evidence");
    await call("scene_get", { sceneId, images: "material_diagnostic" });
    await call("scene_get", { sceneId, images: "render" });
    await call("scene_get", { sceneId, images: "global_diff" });
    await call("scene_get", { sceneId, images: "alignment" });
    const fEvReq = await call("scene_appearance_evidence", { sceneId, inspectionId: fMeta.inspection.id, targetId: "t_tower" });
    assert.equal(fEvReq.isError, undefined, JSON.stringify(fEvReq.content));
    await store.settled();
    const fEvMeta = (await call("scene_get", { sceneId, images: "appearance_evidence", appearanceTargetId: "t_tower" })).structuredContent as any;
    const fEvidenceId = fEvMeta.inspection.appearanceEvidence[0].id;
    const fRev = await call("scene_review", {
      sceneId, iteration: fMeta.iteration, inspectionId: fMeta.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: false, evidence: "Tower spire silhouette is 15% too wide", correction: "Narrow upper spire in geometry" },
        { nodeId: "ground", passed: true, evidence: "OK" },
      ],
      criteria: [
        { id: "c_geom", passed: false, evidence: "Spire too wide" },
        { id: "c_comp", passed: true, evidence: "OK" },
        { id: "c_mat", passed: true, evidence: "OK" },
        { id: "c_light", passed: true, evidence: "OK" },
      ],
      referenceEvidence: [{ reference: "reference", matches: false, observation: "Tower silhouette differs" }],
      appearanceFindings: [{ targetId: "t_tower", evidenceId: fEvidenceId, targetPassed: true, protectedPassed: true }],
      referenceAlignment: [
        { id: "anc_tower", renderBox: [0.18, 0.25, 0.48, 0.72], evidence: "OK" },
        { id: "anc_ground", renderBox: [0.0, 0.67, 1.0, 1.0], evidence: "OK" },
      ],
      perceptualGaps: [{
        id: "gap_spire",
        regionBox: [0.22, 0.25, 0.44, 0.45],
        observation: "Upper tower spire is noticeably wider than reference",
        rootLayer: "macro_geometry",
        severity: "blocker",
        correction: "Narrow the upper tower spire in geometry",
        affectedNodeIds: ["hero_tower"],
      }],
      observations: [
        { criterionId: "c_geom", nodeId: "hero_tower", referenceView: "reference", target: "Slim spire", actual: "Wide spire", evidence: "global_diff", sceneEvidence: "Hero_Tower", reason: "Width off", correction: "Scale spire X/Y", acceptance: "Matches silhouette" },
        { criterionId: "c_comp", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_mat", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_light", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
      ],
      visualScore: 76, regressions: [], repairable: true, nextAction: "Backprop to geometry for hero_tower",
    });
    assert.equal(fRev.isError, undefined, JSON.stringify(fRev.content));
    const afterFinalGap = fRev.structuredContent as any;
    assert.equal(afterFinalGap.workflowState.recommendedBackprop?.action, "revise");
    assert.equal(afterFinalGap.workflowState.recommendedBackprop?.targetPhase, "geometry");
    assert.deepEqual(afterFinalGap.workflowState.recommendedBackprop?.scopeNodeIds, ["hero_tower"]);
    assert.equal(afterFinalGap.workflowState.backpropBudget?.remaining, 3);

    // 7. Cross-stage scene_revise from FINAL -> GEOMETRY (hop 1/3), preserving returnPhase="final"!
    const revHop1 = await call("scene_revise", {
      sceneId,
      targetPhase: "geometry",
      additionalBudget: 2,
      feedback: "Narrow upper tower spire to match global_diff",
      scopeNodeIds: ["hero_tower"],
      sourceGapIds: ["gap_spire"],
      expectedIteration: afterFinalGap.iteration,
      expectedPhase: "final",
      expectedStatus: afterFinalGap.stage,
      expectedUpdatedAt: afterFinalGap.updatedAt,
      requestId: "backprop-hop-1",
    });
    assert.equal(revHop1.isError, undefined, JSON.stringify(revHop1.content));
    const revState1 = revHop1.structuredContent as any;
    assert.equal(revState1.workflowState.phase, "geometry");
    assert.equal(revState1.activeRevision.returnPhase, "final");
    assert.deepEqual(revState1.activeRevision.sourceGapIds, ["gap_spire"]);

    // Run scoped geometry edit -> pass geometry -> auto zero-edit composition revalidation -> auto-return directly to FINAL!
    const hop1Edit = await runEdit();
    await call("scene_get", { sceneId, images: "local_crops" });
    const hop1Rev = await call("scene_review", {
      sceneId, iteration: hop1Edit.iteration, inspectionId: hop1Edit.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "Spire narrowed and aligned" },
      ],
      criteria: [{ id: "c_geom", passed: true, evidence: "Spire fixed" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "Fixed" }],
      observations: [{ criterionId: "c_geom", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
      visualScore: 91, regressions: [], repairable: false, nextAction: "Revalidate composition",
    });
    assert.equal(hop1Rev.isError, undefined, JSON.stringify(hop1Rev.content));
    await store.settled();

    // Now in compositionRevalidation -> inspect alignment & pass -> automatically returns to FINAL with compositionApproved=true!
    const compRevalMeta = (await call("scene_get", { sceneId, images: "none" })).structuredContent as any;
    assert.equal(compRevalMeta.workflowState.phase, "composition");
    assert.equal(compRevalMeta.pendingReturnPhase, "final");
    await call("scene_get", { sceneId, images: "alignment" });
    const compRevalPass = await call("scene_review", {
      sceneId, iteration: compRevalMeta.iteration, inspectionId: compRevalMeta.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "Aligned" },
        { nodeId: "ground", passed: true, evidence: "Aligned" },
      ],
      criteria: [{ id: "c_comp", passed: true, evidence: "OK" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
      referenceAlignment: [
        { id: "anc_tower", renderBox: [0.18, 0.25, 0.48, 0.72], evidence: "OK" },
        { id: "anc_ground", renderBox: [0.0, 0.67, 1.0, 1.0], evidence: "OK" },
      ],
      observations: [{ criterionId: "c_comp", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
      visualScore: 92, regressions: [], repairable: false, nextAction: "Return to final",
    });
    assert.equal(compRevalPass.isError, undefined, JSON.stringify(compRevalPass.content));
    const backInFinal = compRevalPass.structuredContent as any;
    assert.equal(backInFinal.workflowState.phase, "final", "Must return directly to final after structural backprop");
    assert.equal(backInFinal.workflowState.compositionApproved, true);

    // 8. Cross-stage scene_revise from FINAL -> APPEARANCE (hop 2/3): keeps compositionApproved=true and unlocks scene_appearance_search!
    const revHop2 = await call("scene_revise", {
      sceneId,
      targetPhase: "appearance",
      additionalBudget: 2,
      feedback: "Refine warm/cool balance in appearance search",
      scopeNodeIds: [],
      sourceGapIds: ["gap_tone"],
      expectedIteration: backInFinal.iteration,
      expectedPhase: "final",
      expectedStatus: backInFinal.stage,
      expectedUpdatedAt: backInFinal.updatedAt,
      requestId: "backprop-hop-2",
    });
    assert.equal(revHop2.isError, undefined, JSON.stringify(revHop2.content));
    const revState2 = revHop2.structuredContent as any;
    assert.equal(revState2.workflowState.phase, "appearance");
    assert.equal(revState2.workflowState.compositionApproved, true);
    await reviewAppearanceStage(["c_mat", "c_light"]);
    const afterHop2 = (await call("scene_get", { sceneId, images: "none" })).structuredContent as any;
    assert.equal(afterHop2.workflowState.phase, "final", "Appearance backprop must return directly to final");
    assert.equal(afterHop2.backpropHops, 2);

    // 9. Incremental scene_plan_patch from FINAL (hop 3/3): add omitted beacon node without wiping hero_tower!
    const patchRes = await call("scene_plan_patch", {
      sceneId,
      expectedIteration: afterHop2.iteration,
      expectedPhase: "final",
      expectedStatus: afterHop2.stage,
      expectedUpdatedAt: afterHop2.updatedAt,
      requestId: "plan-patch-beacon",
      feedback: "Add omitted high-contrast right beacon spotted in global_diff",
      sourceGapIds: ["gap_missing_beacon"],
      additionalBudget: 2,
      addNodes: [{
        id: "extra_beacon",
        label: "Right Beacon",
        kind: "object",
        parentId: "scene_root",
        blenderObjectNames: ["Extra_Beacon"],
        description: "High-contrast right beacon",
        sceneRole: "subject",
      }],
      replaceAssets: [{ nodeId: "extra_beacon", kind: "structure", reason: "Procedural beacon structure" }],
      upsertReferenceInventory: [{
        reference: "reference",
        elements: [{
          id: "el_beacon",
          label: "Right Beacon",
          layer: "midground",
          targetBox: [0.76, 0.34, 0.94, 0.64],
          visualTraits: "High-contrast beacon",
          nodeId: "extra_beacon",
          distinctIdentity: true,
        }],
      }],
      upsertReferenceChecks: [{
        id: "chk_beacon",
        reference: "reference",
        nodeId: "extra_beacon",
        kind: "box",
        targetBox: [0.76, 0.34, 0.94, 0.64],
        tolerance: 0.08,
      }],
    });
    assert.equal(patchRes.isError, undefined, JSON.stringify(patchRes.content));
    const patched = patchRes.structuredContent as any;
    assert.ok(patched.pendingPlanPatch, "pendingPlanPatch must await plan_overlay + scene_plan_review");
    assert.equal(patched.assetStrategies.length, 1, "Existing hero_tower assetStrategy must be preserved!");

    // Inspect refreshed plan_overlay -> pass scene_plan_review -> opens scoped geometry revision for extra_beacon!
    await call("scene_get", { sceneId, images: "plan_overlay" });
    const patchReview = await call("scene_plan_review", {
      sceneId,
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Patched beacon verified" })),
      referenceEvidence: [{ reference: "reference", observation: "Beacon now covered" }],
    });
    assert.equal(patchReview.isError, undefined, JSON.stringify(patchReview.content));
    const patchActive = patchReview.structuredContent as any;
    assert.equal(patchActive.workflowState.phase, "geometry");
    assert.deepEqual(patchActive.activeRevision.scopeNodeIds, ["extra_beacon"]);
    assert.equal(patchActive.activeRevision.returnPhase, "final");

    // 10. Verify factorGuardCode allows CAMERA edits ONLY when allowCameraEdit=true!
    const [camAllowedBefore, camAllowedAfter] = factorGuardCode("composition", false, {
      nodeIds: [],
      graphObjects: [],
      allowCameraEdit: true,
    });
    assert.match(camAllowedBefore, /_scene_allow_camera_edit/);
    assert.match(camAllowedAfter, /lens.*outside \[14, 120\]mm/);

    // 11. Verify maxBackpropHops (3/3) blocks a 4th cross-stage hop!
    const patchedEdit = await runEdit();
    await call("scene_get", { sceneId, images: "local_crops" });
    await call("scene_review", {
      sceneId, iteration: patchedEdit.iteration, inspectionId: patchedEdit.inspection.id,
      nodeChecklist: [
        { nodeId: "extra_beacon", passed: true, evidence: "Built" },
      ],
      criteria: [{ id: "c_geom", passed: true, evidence: "Beacon added" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
      observations: [{ criterionId: "c_geom", nodeId: "extra_beacon", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
      visualScore: 93, regressions: [], repairable: false, nextAction: "Revalidate",
    });
    await store.settled();
    const reval2 = (await call("scene_get", { sceneId, images: "none" })).structuredContent as any;
    await call("scene_get", { sceneId, images: "alignment" });
    await call("scene_review", {
      sceneId, iteration: reval2.iteration, inspectionId: reval2.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "OK" },
        { nodeId: "ground", passed: true, evidence: "OK" },
        { nodeId: "extra_beacon", passed: true, evidence: "OK" },
      ],
      criteria: [{ id: "c_comp", passed: true, evidence: "OK" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
      referenceAlignment: [
        { id: "anc_tower", renderBox: [0.18, 0.25, 0.48, 0.72], evidence: "OK" },
        { id: "anc_ground", renderBox: [0.0, 0.67, 1.0, 1.0], evidence: "OK" },
      ],
      observations: [{ criterionId: "c_comp", nodeId: "extra_beacon", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
      visualScore: 93, regressions: [], repairable: false, nextAction: "Return to final",
    });
    const exhaustedMeta = (await call("scene_get", { sceneId, images: "none" })).structuredContent as any;
    assert.equal(exhaustedMeta.workflowState.phase, "final");
    assert.equal(exhaustedMeta.backpropHops, 3);
    const hop4 = await call("scene_revise", {
      sceneId,
      targetPhase: "composition",
      additionalBudget: 1,
      feedback: "Attempt 4th hop",
      scopeNodeIds: [],
      allowCameraEdit: true,
      expectedIteration: exhaustedMeta.iteration,
      expectedPhase: "final",
      expectedStatus: exhaustedMeta.stage,
      expectedUpdatedAt: exhaustedMeta.updatedAt,
      requestId: "backprop-hop-4",
    });
    assert.equal(hop4.isError, true, "4th cross-stage backprop hop must be blocked by maxBackpropHops=3");
    assert.match(JSON.stringify(hop4.content), /hop limit reached/i);

    // 12. Returning from an appearance revision to an already-exhausted FINAL stage must grant +1 verification round
    //     (preventing edit-budget deadlock), and same-stage scene_revise(targetPhase="final") must also recover exhausted final scenes!
    // Exhaust final's initial 2/2 budget first.
    const fEdit2 = await runEdit();
    await call("scene_get", { sceneId, images: "render" });
    await call("scene_get", { sceneId, images: "global_diff" });
    await call("scene_get", { sceneId, images: "alignment" });
    await call("scene_get", { sceneId, images: "material_diagnostic" });
    const fRevExhaust = await call("scene_review", {
      sceneId, iteration: fEdit2.iteration, inspectionId: fEdit2.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "OK" },
        { nodeId: "ground", passed: true, evidence: "OK" },
        { nodeId: "extra_beacon", passed: true, evidence: "OK" },
      ],
      criteria: [
        { id: "c_geom", passed: true, evidence: "OK" },
        { id: "c_comp", passed: true, evidence: "OK" },
        { id: "c_mat", passed: true, evidence: "OK" },
        { id: "c_light", passed: false, evidence: "Minor tone tweak requested" },
      ],
      referenceEvidence: [{ reference: "reference", matches: false, observation: "Needs polish" }],
      referenceAlignment: [
        { id: "anc_tower", renderBox: [0.18, 0.25, 0.48, 0.72], evidence: "OK" },
        { id: "anc_ground", renderBox: [0.0, 0.67, 1.0, 1.0], evidence: "OK" },
      ],
      observations: [
        { criterionId: "c_geom", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_comp", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_mat", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_light", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S", reason: "R", correction: "C", acceptance: "Acc" },
      ],
      visualScore: 78, regressions: [], repairable: true, nextAction: "Polish final tone",
    });
    assert.equal(fRevExhaust.isError, undefined, JSON.stringify(fRevExhaust.content));
    const exhaustedFinalMeta = fRevExhaust.structuredContent as any;
    assert.equal(exhaustedFinalMeta.workflowState.phase, "final");
    assert.equal(exhaustedFinalMeta.workflowState.status, "awaiting_review");
    assert.equal(exhaustedFinalMeta.stageAllowances.final.spent, exhaustedFinalMeta.stageAllowances.final.budget);

    // Same-stage scene_revise(targetPhase="final") must work even at maxBackpropHops=3 without consuming a hop or clearing compositionApproved.
    const revFinal = await call("scene_revise", {
      sceneId,
      targetPhase: "final",
      additionalBudget: 1,
      feedback: "Grant 1 final verification round to deliver",
      scopeNodeIds: [],
      expectedIteration: exhaustedFinalMeta.iteration,
      expectedPhase: "final",
      expectedStatus: "awaiting_review",
      expectedUpdatedAt: exhaustedFinalMeta.updatedAt,
      requestId: "final-verification-grant-1",
    });
    assert.equal(revFinal.isError, undefined, JSON.stringify(revFinal.content));
    const revFinalState = revFinal.structuredContent as any;
    assert.equal(revFinalState.workflowState.phase, "final");
    assert.equal(revFinalState.workflowState.status, "edit");
    assert.equal(revFinalState.workflowState.compositionApproved, true);
    assert.equal(revFinalState.backpropHops, 3, "Same-stage final revision must not consume a cross-stage backprop hop");

    // Verify factorGuardCode does NOT treat a final revision as a scoped structural revision.
    const [finalRevBefore, finalRevAfter] = factorGuardCode("final", true, { nodeIds: [], graphObjects: [] });
    assert.doesNotMatch(finalRevBefore, /Revision scope violation/);
    assert.doesNotMatch(finalRevAfter, /Revision scope violation/);

    // Complete the final revision via edit + passing review -> lands cleanly in completed / delivery!
    const fEdit3 = await runEdit();
    await call("scene_get", { sceneId, images: "render" });
    await call("scene_get", { sceneId, images: "global_diff" });
    await call("scene_get", { sceneId, images: "alignment" });
    await call("scene_get", { sceneId, images: "material_diagnostic" });
    const evF3 = await call("scene_appearance_evidence", { sceneId, inspectionId: fEdit3.inspection.id, targetId: "t_tower" });
    assert.equal(evF3.isError, undefined, JSON.stringify(evF3.content));
    await store.settled();
    const f3AfterEv = (await call("scene_get", { sceneId, images: "appearance_evidence" })).structuredContent as any;
    const f3EvId = f3AfterEv.inspection.appearanceEvidence.find((e: any) => e.targetId === "t_tower").id;
    const fRevDone = await call("scene_review", {
      sceneId, iteration: fEdit3.iteration, inspectionId: fEdit3.inspection.id,
      nodeChecklist: [
        { nodeId: "hero_tower", passed: true, evidence: "OK" },
        { nodeId: "ground", passed: true, evidence: "OK" },
        { nodeId: "extra_beacon", passed: true, evidence: "OK" },
      ],
      criteria: [
        { id: "c_geom", passed: true, evidence: "OK" },
        { id: "c_comp", passed: true, evidence: "OK" },
        { id: "c_mat", passed: true, evidence: "OK" },
        { id: "c_light", passed: true, evidence: "OK" },
      ],
      appearanceFindings: [{ targetId: "t_tower", evidenceId: f3EvId, targetPassed: true, protectedPassed: true }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "Delivered" }],
      referenceAlignment: [
        { id: "anc_tower", renderBox: [0.18, 0.25, 0.48, 0.72], evidence: "OK" },
        { id: "anc_ground", renderBox: [0.0, 0.67, 1.0, 1.0], evidence: "OK" },
      ],
      observations: [
        { criterionId: "c_geom", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_comp", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_mat", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        { criterionId: "c_light", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
      ],
      visualScore: 95, regressions: [], repairable: false, nextAction: "Export delivery",
    });
    assert.equal(fRevDone.isError, undefined, JSON.stringify(fRevDone.content));
    const delivered = fRevDone.structuredContent as any;
    assert.equal(delivered.workflowState.status, "completed");
    assert.equal(delivered.workflowState.presentation.purpose, "delivery");
    assert.equal(delivered.activeRevision, undefined);

    await client.close();
  } finally {
    if (prevRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = prevRoots;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Returning from appearance backprop to an exhausted final stage grants 1 verification round instead of deadlocking", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uni-blender-return-allowance-"));
  try {
    const refPath = join(dir, "ref.png");
    writeFileSync(refPath, makeStructuredReferencePng(160, 120));
    const prevRoots = process.env.LOCAL_REFERENCE_ROOTS;
    process.env.LOCAL_REFERENCE_ROOTS = dir;
    try {
      const store = new SceneStore(dir, new MockClosedLoopBlender());
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = createMcpServer(store, "http://127.0.0.1:4312");
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
      const call = async (name: string, args: Record<string, unknown>) =>
        await client.callTool({ name, arguments: args }) as { isError?: boolean; content: unknown; structuredContent?: Record<string, unknown> };

      const created = await call("scene_create", {
        prompt: "Minimal scene",
        reference: { local_path: refPath },
      });
      assert.equal(created.isError, undefined, JSON.stringify(created.content));
      const sceneId = (created.structuredContent as any).id as string;
      await store.settled();
      const plan: Plan = {
        summary: "Minimal workflow test",
        referenceMode: "reconstruction",
        referenceConsistency: "primary_anchored",
        visualThreshold: 80,
        criteria: [
          { id: "c_g", scope: "global", severity: "blocker", description: "Geometry" },
          { id: "c_c", scope: "global", severity: "blocker", description: "Composition" },
          { id: "c_m", scope: "global", severity: "blocker", description: "Materials" },
          { id: "c_l", scope: "global", severity: "blocker", description: "Lighting" },
          { id: "c_a", scope: "global", severity: "blocker", description: "Appearance" },
        ],
        workflow: {
          stages: [
            { name: "geometry", criterionIds: ["c_g"], budget: 1 },
            { name: "composition", criterionIds: ["c_c"], budget: 1 },
            { name: "materials_base", criterionIds: ["c_m"], budget: 1 },
            { name: "lighting_base", criterionIds: ["c_l"], budget: 1 },
            { name: "appearance", criterionIds: ["c_a"], budget: 1 },
            { name: "final", criterionIds: ["c_g", "c_c", "c_m", "c_l", "c_a"], budget: 1 },
          ],
          compositionApproval: true,
        },
        graph: [
          { id: "scene_root", label: "Root", kind: "group", parentId: null, blenderObjectNames: [], description: "Root", relations: [] },
          { id: "hero_tower", label: "Tower", kind: "object", parentId: "scene_root", blenderObjectNames: ["Hero_Tower"], description: "Tower", sceneRole: "architecture", relations: [] },
          { id: "ground", label: "Ground", kind: "object", parentId: "scene_root", blenderObjectNames: ["Ground_Plane"], description: "Ground", sceneRole: "terrain", relations: [] },
        ],
        assets: [
          { nodeId: "hero_tower", kind: "procedural_architecture", reason: "Procedural tower" },
          { nodeId: "ground", kind: "structure", reason: "Ground" },
        ],
        referenceAnchors: [
          { id: "anc_tower", description: "Tower", targetBox: [0.18, 0.25, 0.48, 0.72] },
          { id: "anc_ground", description: "Ground", targetBox: [0.0, 0.67, 1.0, 1.0] },
        ],
        referenceChecks: [
          { id: "chk_tower", reference: "reference", nodeId: "hero_tower", kind: "box", targetBox: [0.18, 0.25, 0.48, 0.72], tolerance: 0.08 },
        ],
        appearanceTargets: [
          { id: "t_tower", criterionId: "c_a", reference: "reference", targetBox: [0.18, 0.35, 0.48, 0.65], protectedBox: [0.05, 0.02, 0.6, 0.28] },
        ],
        steps: ["Build"],
      };
      const planRes = await call("scene_plan", { sceneId, ...plan });
      assert.equal(planRes.isError, undefined, JSON.stringify(planRes.content));
      await call("scene_get", { sceneId, images: "plan_overlay" });
      await call("scene_plan_review", {
        sceneId,
        checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "OK" })),
        referenceEvidence: [{ reference: "reference", observation: "OK" }],
      });

      const runEdit = async () => {
        const res = await call("scene_edit", { sceneId, code: "# noop", notes: "edit" });
        assert.equal(res.isError, undefined, JSON.stringify(res.content));
        await store.settled();
        return (await call("scene_get", { sceneId, images: "none" })).structuredContent as any;
      };

      const anchors = [
        { id: "anc_tower", renderBox: [0.18, 0.25, 0.48, 0.72], evidence: "OK" },
        { id: "anc_ground", renderBox: [0.0, 0.67, 1.0, 1.0], evidence: "OK" },
      ];

      // Pass geometry -> composition -> user approval -> pass appearance -> enter final
      const g = await runEdit();
      await call("scene_get", { sceneId, images: "local_crops" });
      await call("scene_review", {
        sceneId, iteration: g.iteration, inspectionId: g.inspection.id,
        criteria: [{ id: "c_g", passed: true, evidence: "OK" }],
        referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
        observations: [{ criterionId: "c_g", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
        visualScore: 90, regressions: [], repairable: false, nextAction: "Next",
      });
      const c = await runEdit();
      await call("scene_get", { sceneId, images: "alignment" });
      await call("scene_review", {
        sceneId, iteration: c.iteration, inspectionId: c.inspection.id,
        criteria: [{ id: "c_c", passed: true, evidence: "OK" }],
        referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
        referenceAlignment: anchors,
        observations: [{ criterionId: "c_c", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
        visualScore: 90, regressions: [], repairable: false, nextAction: "Approve",
      });
      await store.settled();
      await call("scene_review_decision", { sceneId, approved: true });
      for (const stageIdx of [0, 1, 2]) {
        const st = await runEdit();
        await call("scene_get", { sceneId, images: "render" });
        await call("scene_get", { sceneId, images: "global_diff" });
        await call("scene_get", { sceneId, images: "material_diagnostic" });
        const expIds: string[] = st.expectedCriterionIds;
        let appearanceFindings: unknown[] | undefined;
        if (stageIdx === 2 || expIds.includes("c_a")) {
          await call("scene_appearance_evidence", { sceneId, inspectionId: st.inspection.id, targetId: "t_tower" });
          await store.settled();
          const evRes = (await call("scene_get", { sceneId, images: "appearance_evidence" })).structuredContent as any;
          appearanceFindings = [{ targetId: "t_tower", evidenceId: evRes.inspection.appearanceEvidence[0].id, targetPassed: true, protectedPassed: true }];
        }
        const rv = await call("scene_review", {
          sceneId, iteration: st.iteration, inspectionId: st.inspection.id,
          criteria: expIds.map((id) => ({ id, passed: true, evidence: "OK" })),
          ...(appearanceFindings ? { appearanceFindings } : {}),
          referenceEvidence: [{ reference: "reference", matches: true, observation: "OK" }],
          observations: expIds.map((id) => ({ criterionId: id, nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" })),
          visualScore: 90, regressions: [], repairable: false, nextAction: "Next",
        });
        assert.equal(rv.isError, undefined, JSON.stringify(rv.content));
      }

      // Exhaust final's 1/1 budget with a failed review -> awaiting_review!
      const f1 = await runEdit();
      await call("scene_get", { sceneId, images: "render" });
      await call("scene_get", { sceneId, images: "global_diff" });
      await call("scene_get", { sceneId, images: "alignment" });
      await call("scene_get", { sceneId, images: "material_diagnostic" });
      const f1Rev = await call("scene_review", {
        sceneId, iteration: f1.iteration, inspectionId: f1.inspection.id,
        criteria: [
          { id: "c_g", passed: true, evidence: "OK" },
          { id: "c_c", passed: true, evidence: "OK" },
          { id: "c_m", passed: true, evidence: "OK" },
          { id: "c_l", passed: true, evidence: "OK" },
          { id: "c_a", passed: false, evidence: "Needs appearance tweak" },
        ],
        referenceEvidence: [{ reference: "reference", matches: false, observation: "Tweak" }],
        referenceAlignment: anchors,
        observations: [
          { criterionId: "c_g", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_c", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_m", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_l", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_a", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S", reason: "R", correction: "C", acceptance: "Acc" },
        ],
        visualScore: 70, regressions: [], repairable: true, nextAction: "Revise appearance",
      });
      const f1Meta = f1Rev.structuredContent as any;
      assert.equal(f1Meta.workflowState.phase, "final");
      assert.equal(f1Meta.workflowState.status, "awaiting_review");
      assert.equal(f1Meta.stageAllowances.final.spent, 1);
      assert.equal(f1Meta.stageAllowances.final.budget, 1);

      // Reopen appearance from exhausted final, finish appearance via acceptGaps -> returns to final with +1 verification round!
      const revApp = await call("scene_revise", {
        sceneId,
        targetPhase: "appearance",
        additionalBudget: 1,
        feedback: "Refine rain and mist",
        scopeNodeIds: [],
        expectedIteration: f1Meta.iteration,
        expectedPhase: "final",
        expectedStatus: "awaiting_review",
        expectedUpdatedAt: f1Meta.updatedAt,
        requestId: "backprop-app-exhausted-final",
      });
      assert.equal(revApp.isError, undefined, JSON.stringify(revApp.content));
      const a2 = await runEdit();
      await call("scene_get", { sceneId, images: "render" });
      await call("scene_get", { sceneId, images: "global_diff" });
      await call("scene_get", { sceneId, images: "material_diagnostic" });
      const a2Exp: string[] = a2.expectedCriterionIds;
      const a2Rev = await call("scene_review", {
        sceneId, iteration: a2.iteration, inspectionId: a2.inspection.id,
        criteria: a2Exp.map((id) => ({ id, passed: id !== "c_a", evidence: id === "c_a" ? "Minor color drift" : "OK" })),
        referenceEvidence: [{ reference: "reference", matches: true, observation: "Looks good" }],
        observations: a2Exp.map((id) => ({
          criterionId: id, nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S",
          ...(id === "c_a" ? { reason: "R", correction: "C", acceptance: "Acc" } : {}),
        })),
        visualScore: 75, regressions: [], repairable: true, nextAction: "Accept and return to final",
      });
      assert.equal(a2Rev.isError, undefined, JSON.stringify(a2Rev.content));
      const a2Decision = (a2Rev.structuredContent as any).workflowState.pendingDecision;
      assert.ok(a2Decision, "Exhausted appearance revision should pause for decision");
      const acceptedBack = await call("scene_review_decision", {
        sceneId, approved: true, acceptGaps: true, reviewId: a2Decision.reviewId,
      });
      assert.equal(acceptedBack.isError, undefined, JSON.stringify(acceptedBack.content));
      const backFinal = acceptedBack.structuredContent as any;
      assert.equal(backFinal.workflowState.phase, "final");
      assert.equal(backFinal.workflowState.status, "edit");
      assert.equal(backFinal.stageAllowances.final.spent, 1);
      assert.equal(backFinal.stageAllowances.final.budget, 2, "Returning to an exhausted final stage must grant 1 verification round");

      // Confirm scene_edit in final now SUCCEEDS instead of deadlocking!
      const f2 = await runEdit();
      await call("scene_get", { sceneId, images: "render" });
      await call("scene_get", { sceneId, images: "global_diff" });
      await call("scene_get", { sceneId, images: "alignment" });
      await call("scene_get", { sceneId, images: "material_diagnostic" });
      await call("scene_appearance_evidence", { sceneId, inspectionId: f2.inspection.id, targetId: "t_tower" });
      await store.settled();
      const f2Ev = (await call("scene_get", { sceneId, images: "appearance_evidence" })).structuredContent as any;
      const f2Pass = await call("scene_review", {
        sceneId, iteration: f2.iteration, inspectionId: f2.inspection.id,
        criteria: [
          { id: "c_g", passed: true, evidence: "OK" },
          { id: "c_c", passed: true, evidence: "OK" },
          { id: "c_m", passed: true, evidence: "OK" },
          { id: "c_l", passed: true, evidence: "OK" },
          { id: "c_a", passed: true, evidence: "OK" },
        ],
        appearanceFindings: [{ targetId: "t_tower", evidenceId: f2Ev.inspection.appearanceEvidence[0].id, targetPassed: true, protectedPassed: true }],
        referenceEvidence: [{ reference: "reference", matches: true, observation: "Perfect" }],
        referenceAlignment: anchors,
        observations: [
          { criterionId: "c_g", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_c", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_m", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_l", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
          { criterionId: "c_a", nodeId: "hero_tower", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" },
        ],
        visualScore: 94, regressions: [], repairable: false, nextAction: "Export",
      });
      assert.equal(f2Pass.isError, undefined, JSON.stringify(f2Pass.content));
      assert.equal((f2Pass.structuredContent as any).workflowState.status, "completed");
      assert.equal((f2Pass.structuredContent as any).workflowState.presentation.purpose, "delivery");
      await client.close();
    } finally {
      if (prevRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
      else process.env.LOCAL_REFERENCE_ROOTS = prevRoots;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
