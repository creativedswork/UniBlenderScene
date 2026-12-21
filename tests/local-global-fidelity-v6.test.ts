import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/service/server.js";
import { SceneStore, type Plan, type SceneNode } from "../src/service/store.js";
import {
  buildLocalCropsPanel,
  measureReferenceChecks,
  type ReferenceCapture,
  type ReferenceCheck,
} from "../src/service/reference-checks.js";
import { factorGuardCode } from "../src/service/blender.js";
import type { BlenderExecutor } from "../src/service/blender-pool.js";

function makeColoredPng(width: number, height: number, fill: [number, number, number, number]): PNG {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    png.data[i * 4] = fill[0];
    png.data[i * 4 + 1] = fill[1];
    png.data[i * 4 + 2] = fill[2];
    png.data[i * 4 + 3] = fill[3];
  }
  return png;
}

test("Task 1: Staged workflow self-heals silently in edit until local/global checklists pass, pausing for user confirmation only on passed composition or budget stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "v6-self-heal-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const png = makeColoredPng(64, 36, [120, 170, 220, 255]);
    const refPath = join(root, "ref.png");
    writeFileSync(refPath, PNG.sync.write(png));

    let silIou = 0.85;
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        for (const m of code.matchAll(/filepath\s*=\s*("([^"]+\.png)"|'([^']+\.png)')/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, PNG.sync.write(png));
        }
        for (const m of code.matchAll(/"output":\s*"([^"]+\.png)"/g)) {
          writeFileSync(m[1]!, PNG.sync.write(png));
        }
        if (code.includes('result = {"reviewViews": 5}')) {
          for (const m of code.matchAll(/"([^"\n]+review-(?:main|front|side|top|perspective)\.png)"/g)) {
            writeFileSync(m[1]!, PNG.sync.write(png));
          }
        }
        return {
          objectCount: 4,
          objects: [],
          camera: "Reference Camera 1",
          nodeBounds: {
            meadow_terrain: { objectCount: 1 },
            castle_complex: { objectCount: 2 },
            castle_keep: { objectCount: 1 },
            wildflower_meadow: { objectCount: 1 },
          },
          referenceCaptures: [
            { id: "chk_terrain_sil", camera: "Reference Camera 1", samples: [], iou: silIou, actualPixels: 900, targetPixels: 1000, actualBox: [0, 0.40, 1, 1] },
            { id: "chk_castle_sil", camera: "Reference Camera 1", samples: [], iou: silIou, actualPixels: 400, targetPixels: 450, actualBox: [0.22, 0.22, 0.68, 0.54] },
            { id: "chk_keep_sil", camera: "Reference Camera 1", samples: [], iou: silIou, actualPixels: 120, targetPixels: 140, actualBox: [0.35, 0.14, 0.52, 0.34] },
            { id: "chk_flower_box", camera: "Reference Camera 1", samples: [], actualBox: [0, 0.68, 1, 1] },
          ],
        };
      },
    };

    const store = new SceneStore(root, fakeBlender);
    const scene = store.create("复刻如图山丘城堡场景", { local_path: refPath, label: "Primary view" });
    await store.settled();

    const graph: SceneNode[] = [
      { id: "meadow_terrain", label: "Valley Terrain", kind: "object", parentId: null, blenderObjectNames: ["Meadow_Terrain"], description: "U-shaped valley", sceneRole: "terrain" },
      { id: "castle_complex", label: "Castle Walls", kind: "object", parentId: null, blenderObjectNames: ["Castle_Walls"], description: "Stone curtain walls", sceneRole: "architecture" },
      { id: "castle_keep", label: "Central Keep", kind: "part", parentId: "castle_complex", blenderObjectNames: ["Castle_Keep"], description: "Tall central keep", sceneRole: "architecture" },
      { id: "wildflower_meadow", label: "Wildflower Meadow", kind: "object", parentId: null, blenderObjectNames: ["Flower_Scatter"], description: "Dense low wildflowers", sceneRole: "scatter_layer" },
    ];

    const plan: Plan = {
      summary: "Hilltop castle and meadow",
      criteria: [{ id: "c1", description: "Fidelity to reference", severity: "blocker" }],
      steps: ["Build local assets, align global composition, refine materials and final"],
      visualThreshold: 85,
      referenceConsistency: "primary_anchored",
      graph,
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Continuous terrain" },
        { nodeId: "castle_complex", kind: "procedural_architecture", reason: "Multi-part stone walls" },
        { nodeId: "castle_keep", kind: "procedural_architecture", reason: "Central spire keep" },
        { nodeId: "wildflower_meadow", kind: "procedural_scatter", reason: "Near-camera flower carpet" },
      ],
      referenceInventory: [{
        reference: "reference",
        elements: [
          { id: "el_terrain", label: "Valley Hillside", layer: "midground", targetBox: [0, 0.40, 1, 1], visualTraits: "U-shaped grassy valley slopes", nodeId: "meadow_terrain" },
          { id: "el_castle", label: "Curtain Walls", layer: "midground", targetBox: [0.22, 0.22, 0.68, 0.54], visualTraits: "Crenelated walls and twin gatehouse arches", nodeId: "castle_complex", distinctIdentity: true },
          { id: "el_keep", label: "Central Keep", layer: "midground", targetBox: [0.35, 0.14, 0.52, 0.34], visualTraits: "Tall keep with conical terracotta roof", nodeId: "castle_keep", distinctIdentity: true },
          { id: "el_flower", label: "Foreground Flowers", layer: "foreground", targetBox: [0, 0.68, 1, 1], visualTraits: "Dense colorful wildflowers 0.25m tall", nodeId: "wildflower_meadow" },
        ],
      }],
      referenceAnchors: [
        { id: "anc_castle", description: "Castle silhouette", targetBox: [0.22, 0.14, 0.68, 0.54] },
        { id: "anc_meadow", description: "Foreground meadow", targetBox: [0, 0.68, 1, 1] },
      ],
      referenceChecks: [
        { id: "chk_terrain_sil", kind: "silhouette", reference: "reference", nodeId: "meadow_terrain", tolerance: 0.25, targetPolygon: [[0, 0.40], [0.45, 0.60], [1, 0.46], [1, 1], [0, 1]] },
        { id: "chk_castle_sil", kind: "silhouette", reference: "reference", nodeId: "castle_complex", tolerance: 0.28, targetPolygon: [[0.22, 0.54], [0.22, 0.28], [0.68, 0.28], [0.68, 0.54]] },
        { id: "chk_keep_sil", kind: "silhouette", reference: "reference", nodeId: "castle_keep", tolerance: 0.30, targetPolygon: [[0.35, 0.34], [0.44, 0.14], [0.52, 0.34], [0.44, 0.34]] },
        { id: "chk_flower_box", kind: "box", reference: "reference", nodeId: "wildflower_meadow", tolerance: 0.08, targetBox: [0, 0.68, 1, 1] },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c1"], budget: 3 },
          { name: "composition", criterionIds: ["c1"], budget: 3 },
          { name: "materials", criterionIds: ["c1"], budget: 2 },
          { name: "final", criterionIds: ["c1"], budget: 2 },
        ],
      },
    };

    store.plan(scene.id, plan);
    store.reviewGraph(scene.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
      referenceEvidence: [{ reference: "reference", observation: "All elements mapped" }],
    });

    const allNodesPass = [
      { nodeId: "meadow_terrain", passed: true, evidence: "Smooth valley slope" },
      { nodeId: "castle_complex", passed: true, evidence: "Twin gatehouse arches and staggered towers match local crop" },
      { nodeId: "castle_keep", passed: true, evidence: "Conical spire matches local crop" },
      { nodeId: "wildflower_meadow", passed: true, evidence: "Low dense flower clusters match local crop" },
    ];

    // 1. Geometry round 1 fails local asset checklist -> MUST stay in edit (NOT awaiting_review!)
    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      iteration: 1,
      inspectionId: scene.inspection!.id,
      nodeChecklist: allNodesPass.map((n) =>
        n.nodeId === "castle_complex"
          ? { nodeId: n.nodeId, passed: false, evidence: "Missing twin gatehouse arches", correction: "Carve twin arches on left curtain wall" }
          : n,
      ),
      criteria: [{ id: "c1", passed: false, evidence: "Local gatehouse arches missing" }],
      referenceEvidence: [{ reference: "reference", matches: false, observation: "Left gatehouse lacks twin arches" }],
      observations: [{
        criterionId: "c1", nodeId: "castle_complex", referenceView: "reference",
        target: "Twin gatehouse arches", actual: "Solid wall", evidence: "Local crop", sceneEvidence: "Castle_Walls",
        reason: "Unmodeled gatehouse", correction: "Boolean carve twin arches", acceptance: "Two visible arches in local crop",
      }],
      visualScore: 76,
      regressions: [],
      repairable: true,
      nextAction: "Carve twin arches on left curtain wall",
    });
    assert.equal(scene.stage, "edit", "Unmet geometry review within budget must silently loop back to edit without bothering user!");
    assert.equal(scene.workflowIndex, 0, "Must remain in geometry until local asset checklist passes");
    assert.equal(scene.reviewFeedback, "Carve twin arches on left curtain wall");
    assert.ok(scene.remainingGaps?.includes("node:castle_complex"));

    // 2. Geometry round 2 passes all local checks -> silently advances to composition (edit)!
    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      iteration: 2,
      inspectionId: scene.inspection!.id,
      nodeChecklist: allNodesPass,
      criteria: [{ id: "c1", passed: true, evidence: "All local assets match crops" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "Local assets aligned" }],
      observations: [{
        criterionId: "c1", nodeId: "castle_complex", referenceView: "reference",
        target: "Local asset shapes", actual: "Matched", evidence: "Local crops", sceneEvidence: "Castle_Walls",
      }],
      visualScore: 88,
      regressions: [],
      repairable: false,
      nextAction: "Proceed to global composition alignment",
    });
    assert.equal(scene.workflowIndex, 1, "Passing geometry must silently advance to composition");
    assert.equal(scene.stage, "edit", "Composition starts in edit");

    // 3. Composition round 1 has global anchor mismatch -> MUST silently loop back to edit (NOT awaiting_review!)
    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      iteration: 3,
      inspectionId: scene.inspection!.id,
      nodeChecklist: allNodesPass,
      criteria: [{ id: "c1", passed: true, evidence: "Assets present" }],
      referenceAlignment: [
        { id: "anc_castle", renderBox: [0.35, 0.14, 0.80, 0.54], evidence: "Shifted right by 13%" },
        { id: "anc_meadow", renderBox: [0, 0.68, 1, 1], evidence: "Meadow aligned" },
      ],
      referenceEvidence: [{ reference: "reference", matches: false, observation: "Castle shifted too far right globally" }],
      observations: [{
        criterionId: "c1", nodeId: "castle_complex", referenceView: "reference",
        target: "Centered left-midground", actual: "Shifted right", evidence: "Global overlay", sceneEvidence: "Castle_Walls",
      }],
      visualScore: 80,
      regressions: [],
      repairable: true,
      nextAction: "Pan camera / translate castle to center X=[0.22, 0.68]",
    });
    assert.equal(scene.stage, "edit", "Unmet composition review within budget must self-heal in edit before showing to user!");
    assert.equal(scene.workflowIndex, 1);

    // 4. Composition round 2 passes 100% of global checks -> NOW pauses at awaiting_review with purpose="confirmation"!
    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      iteration: 4,
      inspectionId: scene.inspection!.id,
      nodeChecklist: allNodesPass,
      criteria: [{ id: "c1", passed: true, evidence: "Global framing and silhouettes aligned" }],
      referenceAlignment: [
        { id: "anc_castle", renderBox: [0.22, 0.14, 0.68, 0.54], evidence: "Aligned" },
        { id: "anc_meadow", renderBox: [0, 0.68, 1, 1], evidence: "Aligned" },
      ],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "Global composition matches reference" }],
      observations: [{
        criterionId: "c1", nodeId: "castle_complex", referenceView: "reference",
        target: "Aligned", actual: "Aligned", evidence: "Overlay", sceneEvidence: "Castle_Walls",
      }],
      visualScore: 92,
      regressions: [],
      repairable: false,
      nextAction: "Await user composition confirmation",
    });
    await store.settled();
    assert.equal(scene.stage, "awaiting_review", "100% aligned composition must pause for user confirmation");
    assert.equal(store.workflowState(scene).presentation.purpose, "confirmation");
    assert.equal(store.workflowState(scene).pendingDecision, undefined);

    // 5. User approves composition -> materials round 1 fails -> self-heals in edit -> round 2 passes -> final passes -> completed!
    store.reviewDecision(scene.id, true);
    assert.equal(store.workflowState(scene).phase, "materials");
    assert.equal(scene.stage, "edit");

    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      iteration: 5,
      inspectionId: scene.inspection!.id,
      nodeChecklist: allNodesPass,
      criteria: [{ id: "c1", passed: false, evidence: "Flowers lack yellow/purple color variety" }],
      referenceEvidence: [{ reference: "reference", matches: false, observation: "Monotone green meadow" }],
      observations: [{
        criterionId: "c1", nodeId: "wildflower_meadow", referenceView: "reference",
        target: "Multi-color petals", actual: "Green only", evidence: "Render", sceneEvidence: "Flower_Scatter",
        reason: "Missing petal shaders", correction: "Add yellow/white/purple/orange shaders", acceptance: "Visible multi-color petals",
      }],
      visualScore: 82,
      regressions: [],
      repairable: true,
      nextAction: "Assign multi-color flower shaders",
    });
    assert.equal(scene.stage, "edit", "Materials failure within budget must also self-heal silently");

    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      iteration: 6,
      inspectionId: scene.inspection!.id,
      nodeChecklist: allNodesPass,
      criteria: [{ id: "c1", passed: true, evidence: "Vibrant stone, grass, and flower materials match" }],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "Colors match" }],
      observations: [{
        criterionId: "c1", nodeId: "wildflower_meadow", referenceView: "reference",
        target: "Multi-color petals", actual: "Matched", evidence: "Render", sceneEvidence: "Flower_Scatter",
      }],
      visualScore: 93,
      regressions: [],
      repairable: false,
      nextAction: "Proceed to final",
    });
    assert.equal(store.workflowState(scene).phase, "final");
    assert.equal(scene.stage, "edit");

    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      iteration: 7,
      inspectionId: scene.inspection!.id,
      nodeChecklist: allNodesPass,
      criteria: [{ id: "c1", passed: true, evidence: "Full-color local and global fidelity verified" }],
      referenceAlignment: [
        { id: "anc_castle", renderBox: [0.22, 0.14, 0.68, 0.54], evidence: "Aligned" },
        { id: "anc_meadow", renderBox: [0, 0.68, 1, 1], evidence: "Aligned" },
      ],
      referenceEvidence: [{ reference: "reference", matches: true, observation: "Complete match" }],
      observations: [{
        criterionId: "c1", nodeId: "castle_complex", referenceView: "reference",
        target: "Final scene", actual: "Matched", evidence: "Render", sceneEvidence: "Castle_Walls",
      }],
      visualScore: 95,
      regressions: [],
      repairable: false,
      nextAction: "Deliver",
    });
    assert.equal(scene.stage, "completed");

    // 6. Verify budget-exhaustion safety circuit-breaker: when stage budget is exhausted (spent === budget),
    // unmet review MUST pause at awaiting_review (purpose="work") rather than looping infinitely!
    const scene2 = store.create("复刻单轮熔断测试", { local_path: refPath, label: "Primary" });
    await store.settled();
    store.plan(scene2.id, {
      ...plan,
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c1"], budget: 1 },
          { name: "composition", criterionIds: ["c1"], budget: 1 },
          { name: "final", criterionIds: ["c1"], budget: 1 },
        ],
      },
    });
    store.reviewGraph(scene2.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
      referenceEvidence: [{ reference: "reference", observation: "OK" }],
    });
    store.edit(scene2.id, "pass");
    await store.settled();
    store.review(scene2.id, {
      iteration: 1,
      inspectionId: scene2.inspection!.id,
      nodeChecklist: allNodesPass.map((n, idx) => idx === 0 ? { nodeId: n.nodeId, passed: false, evidence: "Unresolved", correction: "Fix" } : n),
      criteria: [{ id: "c1", passed: false, evidence: "Unresolved after exhausting budget=1" }],
      referenceEvidence: [{ reference: "reference", matches: false, observation: "Still mismatched" }],
      observations: [{
        criterionId: "c1", nodeId: "meadow_terrain", referenceView: "reference",
        target: "Valley", actual: "Flat", evidence: "Crop", sceneEvidence: "Meadow_Terrain",
        reason: "Flat", correction: "Sculpt", acceptance: "Curved",
      }],
      visualScore: 60,
      regressions: [],
      repairable: true,
      nextAction: "Request additional budget",
    });
    assert.equal(scene2.stage, "awaiting_review", "Exhausting stage budget must trigger circuit-breaker awaiting_review");
    assert.equal(store.workflowState(scene2).presentation.purpose, "work");
    assert.equal(store.workflowState(scene2).pendingDecision?.remainingRounds, 0);
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 2: images='local_crops' builds 1:1 side-by-side crop comparison panels and MCP scene_review enforces local_crops (geometry) and alignment (composition) inspection before acceptance", async () => {
  const root = mkdtempSync(join(tmpdir(), "v6-local-crops-mcp-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const refPng = makeColoredPng(120, 80, [80, 140, 210, 255]);
    const renderPng = makeColoredPng(120, 80, [140, 145, 150, 255]);
    const panelResult = buildLocalCropsPanel(
      PNG.sync.write(refPng),
      PNG.sync.write(renderPng),
      [
        { nodeId: "castle_keep", label: "Central Keep", targetBox: [0.30, 0.12, 0.55, 0.42], actualBox: [0.31, 0.13, 0.54, 0.41], status: "passed" },
        { nodeId: "wildflower_meadow", label: "Foreground Meadow", targetBox: [0.05, 0.68, 0.95, 0.98], actualBox: [0.05, 0.70, 0.95, 0.98], status: "failed" },
      ],
    );
    const decodedPanel = PNG.sync.read(panelResult.png);
    assert.ok(decodedPanel.width >= 3 * 120, "Local crops panel must contain 3 side-by-side columns (ref crop, render crop, 50/50 blend)");
    assert.ok(decodedPanel.height >= 2 * 120, "Local crops panel must stack rows for each inspected node");
    assert.equal(panelResult.rows.length, 2);

    const refPath = join(root, "ref.png");
    writeFileSync(refPath, PNG.sync.write(refPng));

    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        for (const m of code.matchAll(/filepath\s*=\s*("([^"]+\.png)"|'([^']+\.png)')/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, PNG.sync.write(renderPng));
        }
        for (const m of code.matchAll(/"output":\s*"([^"]+\.png)"/g)) {
          writeFileSync(m[1]!, PNG.sync.write(renderPng));
        }
        return {
          objectCount: 3,
          objects: [],
          camera: "Reference Camera 1",
          nodeBounds: {
            meadow_terrain: { objectCount: 1 },
            castle_complex: { objectCount: 2 },
            castle_keep: { objectCount: 1 },
          },
          referenceCaptures: [
            { id: "chk_terrain_sil", camera: "Reference Camera 1", samples: [], iou: 0.86, actualPixels: 900, targetPixels: 1000, actualBox: [0, 0.42, 1, 1] },
            { id: "chk_castle_sil", camera: "Reference Camera 1", samples: [], iou: 0.85, actualPixels: 400, targetPixels: 440, actualBox: [0.22, 0.22, 0.68, 0.54] },
            { id: "chk_keep_sil", camera: "Reference Camera 1", samples: [], iou: 0.84, actualPixels: 120, targetPixels: 135, actualBox: [0.35, 0.14, 0.52, 0.34] },
          ],
        };
      },
    };

    const store = new SceneStore(root, fakeBlender);
    const mcpServer = createMcpServer(store, "http://127.0.0.1:9999");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v6-test-client", version: "1.0.0" });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const created = await client.callTool({
        name: "scene_create",
        arguments: { prompt: "复刻如图场景", reference: { local_path: refPath, label: "Main" } },
      });
      const sceneId = (created.structuredContent as { id: string }).id;
      await store.settled();

      await client.callTool({
        name: "scene_plan",
        arguments: {
          sceneId,
          summary: "Castle on valley hill",
          criteria: [{ id: "c1", description: "Match local and global fidelity", severity: "blocker" }],
          steps: ["Local assets then global composition"],
          visualThreshold: 85,
          referenceConsistency: "primary_anchored",
          graph: [
            { id: "meadow_terrain", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Meadow_Terrain"], description: "Valley", sceneRole: "terrain" },
            { id: "castle_complex", label: "Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle_Walls"], description: "Walls", sceneRole: "architecture" },
            { id: "castle_keep", label: "Keep", kind: "part", parentId: "castle_complex", blenderObjectNames: ["Castle_Keep"], description: "Keep", sceneRole: "architecture" },
          ],
          assets: [
            { nodeId: "meadow_terrain", kind: "structure", reason: "Terrain" },
            { nodeId: "castle_complex", kind: "procedural_architecture", reason: "Walls" },
            { nodeId: "castle_keep", kind: "procedural_architecture", reason: "Keep" },
          ],
          referenceInventory: [{
            reference: "reference",
            elements: [
              { id: "e_t", label: "Terrain", layer: "midground", targetBox: [0, 0.42, 1, 1], visualTraits: "U-valley", nodeId: "meadow_terrain" },
              { id: "e_c", label: "Walls", layer: "midground", targetBox: [0.22, 0.22, 0.68, 0.54], visualTraits: "Crenelated stone walls", nodeId: "castle_complex", distinctIdentity: true },
              { id: "e_k", label: "Keep", layer: "midground", targetBox: [0.35, 0.14, 0.52, 0.34], visualTraits: "Conical spire", nodeId: "castle_keep", distinctIdentity: true },
            ],
          }],
          referenceAnchors: [
            { id: "a1", description: "Castle", targetBox: [0.22, 0.14, 0.68, 0.54] },
            { id: "a2", description: "Hill", targetBox: [0, 0.42, 1, 1] },
          ],
          referenceChecks: [
            { id: "chk_terrain_sil", kind: "silhouette", reference: "reference", nodeId: "meadow_terrain", tolerance: 0.25, targetPolygon: [[0, 0.42], [0.5, 0.58], [1, 0.45], [1, 1], [0, 1]] },
            { id: "chk_castle_sil", kind: "silhouette", reference: "reference", nodeId: "castle_complex", tolerance: 0.25, targetPolygon: [[0.22, 0.54], [0.22, 0.22], [0.68, 0.22], [0.68, 0.54]] },
            { id: "chk_keep_sil", kind: "silhouette", reference: "reference", nodeId: "castle_keep", tolerance: 0.25, targetPolygon: [[0.35, 0.34], [0.44, 0.14], [0.52, 0.34], [0.44, 0.34]] },
          ],
          workflow: {
            stages: [
              { name: "geometry", criterionIds: ["c1"], budget: 2 },
              { name: "composition", criterionIds: ["c1"], budget: 2 },
              { name: "final", criterionIds: ["c1"], budget: 1 },
            ],
          },
        },
      });
      await client.callTool({ name: "scene_get", arguments: { sceneId, images: "plan_overlay" } });
      await client.callTool({
        name: "scene_plan_review",
        arguments: {
          sceneId,
          checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "OK" })),
          referenceEvidence: [{ reference: "reference", observation: "OK" }],
        },
      });

      await client.callTool({ name: "scene_edit", arguments: { sceneId, code: "pass" } });
      await store.settled();
      const geomMeta = (await client.callTool({ name: "scene_get", arguments: { sceneId, images: "none" } })).structuredContent as any;

      const passChecklist = [
        { nodeId: "meadow_terrain", passed: true, evidence: "Smooth valley" },
        { nodeId: "castle_complex", passed: true, evidence: "Walls match" },
        { nodeId: "castle_keep", passed: true, evidence: "Keep matches" },
      ];

      // Blind geometry review without inspecting images="local_crops" MUST be rejected!
      const blindGeomRev = await client.callTool({
        name: "scene_review",
        arguments: {
          sceneId,
          iteration: 1,
          inspectionId: geomMeta.inspection.id,
          nodeChecklist: passChecklist,
          criteria: [{ id: "c1", passed: true, evidence: "Blind pass attempt" }],
          referenceEvidence: [{ reference: "reference", matches: true, observation: "Blind" }],
          observations: [{ criterionId: "c1", nodeId: "castle_complex", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
          visualScore: 90,
          regressions: [],
          repairable: false,
          nextAction: "Advance",
        },
      });
      assert.equal(blindGeomRev.isError, true, "Geometry acceptance without inspecting images='local_crops' must be blocked!");
      assert.match(JSON.stringify(blindGeomRev.content), /local_crops/i);

      // Inspect local_crops -> unlocks geometry acceptance!
      const cropsRes = await client.callTool({ name: "scene_get", arguments: { sceneId, images: "local_crops" } });
      assert.equal(cropsRes.isError, undefined, JSON.stringify(cropsRes.content));
      assert.ok((cropsRes.content as any[]).some((c) => c.type === "image"), "local_crops must return PNG image block");

      const okGeomRev = await client.callTool({
        name: "scene_review",
        arguments: {
          sceneId,
          iteration: 1,
          inspectionId: geomMeta.inspection.id,
          nodeChecklist: passChecklist,
          criteria: [{ id: "c1", passed: true, evidence: "Verified against local_crops" }],
          referenceEvidence: [{ reference: "reference", matches: true, observation: "Local crops verified" }],
          observations: [{ criterionId: "c1", nodeId: "castle_complex", referenceView: "reference", target: "T", actual: "A", evidence: "local_crops", sceneEvidence: "S" }],
          visualScore: 90,
          regressions: [],
          repairable: false,
          nextAction: "Advance to composition",
        },
      });
      assert.equal(okGeomRev.isError, undefined, JSON.stringify(okGeomRev.content));
      assert.equal((okGeomRev.structuredContent as any).workflowState.phase, "composition");

      // Composition edit -> blind review without images="alignment" MUST be rejected!
      await client.callTool({ name: "scene_edit", arguments: { sceneId, code: "pass" } });
      await store.settled();
      const compMeta = (await client.callTool({ name: "scene_get", arguments: { sceneId, images: "none" } })).structuredContent as any;

      const blindCompRev = await client.callTool({
        name: "scene_review",
        arguments: {
          sceneId,
          iteration: 2,
          inspectionId: compMeta.inspection.id,
          nodeChecklist: passChecklist,
          criteria: [{ id: "c1", passed: true, evidence: "Blind global pass" }],
          referenceAlignment: [
            { id: "a1", renderBox: [0.22, 0.14, 0.68, 0.54], evidence: "OK" },
            { id: "a2", renderBox: [0, 0.42, 1, 1], evidence: "OK" },
          ],
          referenceEvidence: [{ reference: "reference", matches: true, observation: "Blind" }],
          observations: [{ criterionId: "c1", nodeId: "castle_complex", referenceView: "reference", target: "T", actual: "A", evidence: "E", sceneEvidence: "S" }],
          visualScore: 91,
          regressions: [],
          repairable: false,
          nextAction: "Confirm",
        },
      });
      assert.equal(blindCompRev.isError, true, "Composition acceptance without inspecting images='alignment' must be blocked!");
      assert.match(JSON.stringify(blindCompRev.content), /alignment/i);

      // Inspect alignment -> unlocks composition acceptance and transitions to awaiting_review confirmation!
      const alignRes = await client.callTool({ name: "scene_get", arguments: { sceneId, images: "alignment" } });
      assert.equal(alignRes.isError, undefined, JSON.stringify(alignRes.content));

      const okCompRev = await client.callTool({
        name: "scene_review",
        arguments: {
          sceneId,
          iteration: 2,
          inspectionId: compMeta.inspection.id,
          nodeChecklist: passChecklist,
          criteria: [{ id: "c1", passed: true, evidence: "Verified global alignment overlay" }],
          referenceAlignment: [
            { id: "a1", renderBox: [0.22, 0.14, 0.68, 0.54], evidence: "OK" },
            { id: "a2", renderBox: [0, 0.42, 1, 1], evidence: "OK" },
          ],
          referenceEvidence: [{ reference: "reference", matches: true, observation: "Global overlay verified" }],
          observations: [{ criterionId: "c1", nodeId: "castle_complex", referenceView: "reference", target: "T", actual: "A", evidence: "alignment", sceneEvidence: "S" }],
          visualScore: 92,
          regressions: [],
          repairable: false,
          nextAction: "Ready for user confirmation",
        },
      });
      assert.equal(okCompRev.isError, undefined, JSON.stringify(okCompRev.content));
      await store.settled();
      const confirmedSnap = (await client.callTool({ name: "scene_get", arguments: { sceneId, images: "none" } })).structuredContent as any;
      assert.equal(confirmedSnap.stage, "awaiting_review");
      assert.equal(confirmedSnap.workflowState.presentation.purpose, "confirmation");
    } finally {
      await client.close();
      await mcpServer.close();
    }
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 3: Large-scale primary terrain (box area >= 0.35) requires a kind='silhouette' polygon check so isolated-stump hills cannot sneak past a rectangular box", async () => {
  const root = mkdtempSync(join(tmpdir(), "v6-terrain-sil-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const png = makeColoredPng(64, 36, [100, 160, 100, 255]);
    const refPath = join(root, "ref.png");
    writeFileSync(refPath, PNG.sync.write(png));

    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        return { objectCount: 2, objects: [] };
      },
    };
    const store = new SceneStore(root, fakeBlender);
    const scene = store.create("复刻如图草坡", { local_path: refPath, label: "Main" });
    await store.settled();

    const basePlan: Plan = {
      summary: "Valley terrain and tower",
      criteria: [{ id: "c1", description: "Match valley and tower", severity: "blocker" }],
      steps: ["Build valley and tower"],
      visualThreshold: 85,
      graph: [
        { id: "meadow_terrain", label: "Valley Hillside", kind: "object", parentId: null, blenderObjectNames: ["Meadow_Terrain"], description: "U-valley", sceneRole: "terrain" },
        { id: "watch_tower", label: "Watch Tower", kind: "object", parentId: null, blenderObjectNames: ["Tower_Base"], description: "Stone tower", sceneRole: "architecture" },
      ],
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Continuous valley" },
        { nodeId: "watch_tower", kind: "procedural_architecture", reason: "Tower" },
      ],
      referenceInventory: [{
        reference: "reference",
        elements: [
          { id: "e_terrain", label: "Valley Hillside", layer: "midground", targetBox: [0, 0.38, 1, 1], visualTraits: "Left slope y=0.38 dipping to valley y=0.60", nodeId: "meadow_terrain" },
          { id: "e_tower", label: "Tower", layer: "midground", targetBox: [0.44, 0.22, 0.56, 0.52], visualTraits: "Stone watchtower", nodeId: "watch_tower", distinctIdentity: true },
        ],
      }],
      referenceAnchors: [
        { id: "a_t", description: "Terrain", targetBox: [0, 0.38, 1, 1] },
        { id: "a_w", description: "Tower", targetBox: [0.44, 0.22, 0.56, 0.52] },
      ],
      referenceChecks: [
        { id: "chk_terrain_box_only", kind: "box", reference: "reference", nodeId: "meadow_terrain", tolerance: 0.08, targetBox: [0, 0.38, 1, 1] },
        { id: "chk_tower_sil", kind: "silhouette", reference: "reference", nodeId: "watch_tower", tolerance: 0.25, targetPolygon: [[0.44, 0.52], [0.44, 0.22], [0.56, 0.22], [0.56, 0.52]] },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c1"], budget: 2 },
          { name: "composition", criterionIds: ["c1"], budget: 2 },
          { name: "final", criterionIds: ["c1"], budget: 1 },
        ],
      },
    };

    assert.throws(
      () => store.plan(scene.id, basePlan),
      /meadow_terrain.*silhouette/i,
      "Large primary terrain (>=35% frame area) with only kind='box' must be rejected!",
    );
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 4 & 5: Composition factor guard unlocks terrain/scatter_layer while freezing discrete assets; inline edit guards block cantilever slabs, flat-shaded terrain, and >1.25m grass spikes; overhead cameras avoid false terrainOcclusion", async () => {
  const [compBefore, compAfter] = factorGuardCode("composition", false, undefined, ["meadow_terrain", "wildflower_meadow"]);
  assert.match(compBefore, /meadow_terrain/, "Composition factor guard must accept mutable terrain/scatter node IDs");
  assert.match(compBefore, /wildflower_meadow/);
  assert.match(compAfter, /Stage scope violation: composition changed frozen/);

  // Overhead camera seeing courtyard grass inside a castle wall box must NOT trigger false terrain occlusion!
  const checks: ReferenceCheck[] = [
    { id: "chk_overhead_castle", kind: "box", reference: "reference-3", nodeId: "castle_complex", tolerance: 0.08, targetBox: [0.20, 0.15, 0.80, 0.75] },
    { id: "chk_eye_buried", kind: "box", reference: "reference", nodeId: "castle_complex", tolerance: 0.08, targetBox: [0.20, 0.24, 0.68, 0.56] },
  ];
  const captures: ReferenceCapture[] = [
    {
      id: "chk_overhead_castle",
      camera: "Reference Camera 3",
      samples: [],
      actualBox: [0.21, 0.16, 0.79, 0.74],
      overheadView: true,
    } as ReferenceCapture,
    {
      id: "chk_eye_buried",
      camera: "Reference Camera 1",
      samples: [],
      actualBox: [0.21, 0.25, 0.67, 0.42],
      terrainOcclusion: 0.34,
      lowerTerrainOcclusion: 0.78,
    },
  ];
  const measured = measureReferenceChecks(checks, captures);
  assert.equal(measured[0]!.status, "passed", "Overhead aerial view with courtyard ground inside walls must pass without false occlusion");
  assert.equal(measured[1]!.status, "failed", "Eye-level camera with lower walls clipped by foreground hill must still fail");
  assert.match(measured[1]!.reason ?? "", /Terrain occlusion violation/i);

  // Verify inline Blender sanity guards are emitted in SceneStore.edit()
  const root = mkdtempSync(join(tmpdir(), "v6-inline-guards-"));
  try {
    let executedCode = "";
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        executedCode = code;
        const png = makeColoredPng(32, 32, [128, 128, 128, 255]);
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        for (const m of code.matchAll(/filepath\s*=\s*("([^"]+\.png)"|'([^']+\.png)')/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, PNG.sync.write(png));
        }
        return { objectCount: 3, objects: [], camera: "Camera" };
      },
    };
    const store = new SceneStore(root, fakeBlender);
    const scene = store.create("Build castle hillside");
    await store.settled();
    store.plan(scene.id, {
      summary: "Castle hillside",
      criteria: [{ id: "c1", description: "Castle and meadow", severity: "blocker" }],
      steps: ["Build"],
      visualThreshold: 85,
      graph: [
        { id: "meadow_terrain", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Meadow_Terrain"], description: "Hill", sceneRole: "terrain" },
        { id: "castle_complex", label: "Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle_Walls"], description: "Walls", sceneRole: "architecture" },
        { id: "wildflower_meadow", label: "Flowers", kind: "object", parentId: null, blenderObjectNames: ["Flower_Scatter"], description: "Grass", sceneRole: "scatter_layer" },
      ],
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Terrain" },
        { nodeId: "castle_complex", kind: "procedural_architecture", reason: "Castle" },
        { nodeId: "wildflower_meadow", kind: "procedural_scatter", reason: "Flowers" },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c1"], budget: 2 },
          { name: "composition", criterionIds: ["c1"], budget: 2 },
          { name: "final", criterionIds: ["c1"], budget: 1 },
        ],
      },
    });
    store.reviewGraph(scene.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "OK" })),
      referenceEvidence: [],
    });
    store.edit(scene.id, "pass");
    await store.settled();

    assert.match(executedCode, /Procedural architecture slab anomaly/, "Must guard against 2x create_grid floating cantilever slabs");
    assert.match(executedCode, /Terrain shading violation/, "Must guard against flat-shaded origami terrain grids");
    assert.match(executedCode, /Procedural scatter scale violation/, "Must guard against >1.25m giant grass/flower spikes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 6: Composition-first gate prevents premature geometry backprop before camera/scale/depth calibration, and scene_optimize enables grounded scale + depth-driven ray-slide scale", async () => {
  const root = mkdtempSync(join(tmpdir(), "v6-comp-first-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const png = makeColoredPng(64, 36, [120, 150, 180, 255]);
    const refPath = join(root, "ref.png");
    writeFileSync(refPath, PNG.sync.write(png));

    let lastOptCode = "";
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        if (code.includes("CompositionOptimizer")) lastOptCode = code;
        for (const m of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, "BLEND");
        }
        for (const m of code.matchAll(/filepath\s*=\s*("([^"]+\.png)"|'([^']+\.png)')/g)) {
          const out = m[2] ?? m[3];
          if (out) writeFileSync(out, PNG.sync.write(png));
        }
        return { objectCount: 2, objects: [] };
      },
    };
    const store = new SceneStore(root, fakeBlender);
    const created = store.create("Castle valley", { local_path: refPath, label: "Main" });
    await store.settled();

    store.plan(created.id, {
      summary: "Castle valley",
      criteria: [{ id: "c1", description: "Castle on hill", severity: "blocker" }],
      steps: ["Build"],
      visualThreshold: 85,
      graph: [
        { id: "meadow_terrain", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Meadow"], description: "Hill", sceneRole: "terrain" },
        { id: "castle_complex", label: "Castle", kind: "object", parentId: null, blenderObjectNames: ["Castle"], description: "Castle", sceneRole: "architecture" },
        { id: "castle_keep", label: "Keep", kind: "part", parentId: "castle_complex", blenderObjectNames: ["Keep"], description: "Keep", sceneRole: "architecture" },
      ],
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Terrain" },
        { nodeId: "castle_complex", kind: "procedural_architecture", reason: "Castle" },
        { nodeId: "castle_keep", kind: "procedural_architecture", reason: "Keep" },
      ],
      referenceAnchors: [
        { id: "meadow_terrain", description: "Valley", targetBox: [0, 0.45, 1, 1] },
        { id: "castle_complex", description: "Castle", targetBox: [0.2, 0.16, 0.68, 0.54] },
      ],
      referenceInventory: [
        {
          reference: "reference",
          elements: [
            { id: "e_terrain", label: "Terrain", visualTraits: "Valley", layer: "foreground", targetBox: [0, 0.45, 1, 1], nodeId: "meadow_terrain" },
            { id: "e_castle", label: "Castle", visualTraits: "Stone castle", layer: "midground", targetBox: [0.2, 0.16, 0.68, 0.54], nodeId: "castle_complex" },
            { id: "e_keep", label: "Keep", visualTraits: "Spire", layer: "midground", targetBox: [0.35, 0.16, 0.52, 0.42], nodeId: "castle_keep" },
          ],
        },
      ],
      referenceChecks: [
        { id: "r1_terrain", reference: "reference", nodeId: "meadow_terrain", kind: "silhouette", targetPolygon: [[0, 0.45], [1, 0.45], [1, 1], [0, 1]], tolerance: 0.25 },
        { id: "r1_castle", reference: "reference", nodeId: "castle_complex", kind: "silhouette", targetPolygon: [[0.2, 0.54], [0.24, 0.22], [0.64, 0.22], [0.68, 0.54]], tolerance: 0.25 },
        { id: "r1_keep", reference: "reference", nodeId: "castle_keep", kind: "silhouette", targetPolygon: [[0.35, 0.42], [0.38, 0.16], [0.49, 0.16], [0.52, 0.42]], tolerance: 0.25 },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c1"], budget: 2 },
          { name: "composition", criterionIds: ["c1"], budget: 4 },
          { name: "final", criterionIds: ["c1"], budget: 1 },
        ],
      },
    });
    const scene = store.get(created.id);
    scene.planOverlayInspected = ["reference"];
    store.reviewGraph(created.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "OK" })),
      referenceEvidence: [{ reference: "reference", observation: "OK" }],
    });

    // Simulate entering composition with spent=0 and BOTH a macro_composition blocker + macro_geometry major gap
    scene.workflowIndex = 1;
    scene.stage = "edit";
    scene.iteration = 2;
    scene.stageAllowances = {
      geometry: { budget: 2, spent: 2 },
      composition: { budget: 4, spent: 0 },
      final: { budget: 1, spent: 0 },
    };
    scene.reviews.push({
      iteration: 2,
      phase: "composition",
      inspectionId: "insp-comp-0",
      criteria: [{ id: "c1", passed: false, evidence: "Castle too close" }],
      observations: [],
      visualScore: 62,
      regressions: [],
      repairable: true,
      nextAction: "Calibrate camera and scale",
      perceptualGaps: [
        { id: "g-comp", regionBox: [0.2, 0.16, 0.68, 0.54], observation: "Castle too close", rootLayer: "macro_composition", severity: "blocker", correction: "Pull camera back", affectedNodeIds: ["castle_complex"], affectsCamera: true },
        { id: "g-geom", regionBox: [0.35, 0.16, 0.52, 0.42], observation: "Keep parapet slightly off", rootLayer: "macro_geometry", severity: "major", correction: "Refine keep", affectedNodeIds: ["castle_keep"] },
      ],
      compositionDepthMetrics: [
        { reference: "reference", severity: "severe_mismatch", nodeDrift: [{ nodeId: "castle_complex", status: "too_close" }], causalRouting: { preferOptimizeCamerasFirst: true } },
      ] as unknown as never[],
    });

    // 1. Composition spent=0 + macro_composition blocker -> MUST NOT hijack into geometry backprop!
    assert.equal(store.workflowState(scene).recommendedBackprop, undefined, "Composition with spent=0 / macro_composition blocker must not recommend geometry backprop prematurely");

    // 2. Running scene_optimize(optimizeCameras=true) must enable grounded scale (allowScale=true) AND auto-enable allowRaySlideScale=true due to too_close depth drift!
    await store.optimize(created.id, { optimizeCameras: true, movableNodeIds: ["castle_complex"] });
    await store.settled();
    assert.match(lastOptCode, /_scale_group_grounded/, "Composition optimizer must include ground-anchored uniform scale helper");
    assert.match(lastOptCode, /\\"allowScale\\":true/, "Composition optimizer must enable allowScale by default");
    assert.match(lastOptCode, /\\"allowRaySlideScale\\":true/, "Severe too_close depth drift must auto-enable allowRaySlideScale");

    // 3. Once composition has spent >= 1 round AND macro_composition blockers / severe depth drift are resolved, remaining macro_geometry major SHOULD recommend geometry backprop!
    const afterOpt = store.get(created.id);
    afterOpt.stage = "edit";
    afterOpt.stageAllowances!.composition!.spent = 1;
    afterOpt.reviews.push({
      iteration: afterOpt.iteration,
      phase: "composition",
      inspectionId: "insp-comp-1",
      criteria: [{ id: "c1", passed: false, evidence: "Framing fixed; keep shape remains" }],
      observations: [],
      visualScore: 79,
      regressions: [],
      repairable: true,
      nextAction: "Repair keep geometry",
      perceptualGaps: [
        { id: "g-geom", regionBox: [0.35, 0.16, 0.52, 0.42], observation: "Keep parapet slightly off", rootLayer: "macro_geometry", severity: "major", correction: "Refine keep", affectedNodeIds: ["castle_keep"] },
      ],
      compositionDepthMetrics: [
        { reference: "reference", severity: "aligned", nodeDrift: [{ nodeId: "castle_complex", status: "aligned" }] },
      ] as unknown as never[],
    });
    const backpropAfterComp = store.workflowState(afterOpt).recommendedBackprop;
    assert.equal(backpropAfterComp?.targetPhase, "geometry", "After composition calibrates camera/depth, genuine remaining macro_geometry gaps must recommend geometry backprop");
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});
