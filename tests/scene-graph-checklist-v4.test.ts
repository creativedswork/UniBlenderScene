import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { checkSceneTools } from "../scripts/check-mcp-tools.js";
import { createMcpServer } from "../src/service/server.js";
import { SceneStore, type Plan, type SceneNode } from "../src/service/store.js";
import { writeGraphExport } from "../src/service/graph-export.js";
import type { BlenderExecutor } from "../src/service/blender-pool.js";

function buildGlbWithNodeExtras(entries: { name: string; sceneNodeId?: string; hasMesh?: boolean }[]): Buffer {
  const meshes = entries.filter((e) => e.hasMesh !== false).map(() => ({
    primitives: [{ attributes: { POSITION: 0 } }],
  }));
  let meshIdx = 0;
  const nodes = entries.map((e) => ({
    name: e.name,
    ...(e.hasMesh !== false ? { mesh: meshIdx++ } : {}),
    ...(e.sceneNodeId ? { extras: { scene_node_id: e.sceneNodeId } } : {}),
  }));
  let jsonText = JSON.stringify({ asset: { version: "2.0" }, meshes, nodes });
  while (Buffer.byteLength(jsonText, "utf8") % 4 !== 0) jsonText += " ";
  const jsonBytes = Buffer.from(jsonText, "utf8");
  const totalLen = 20 + jsonBytes.length;
  const buf = Buffer.alloc(totalLen);
  buf.write("glTF", 0, 4, "ascii");
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(totalLen, 8);
  buf.writeUInt32LE(jsonBytes.length, 12);
  buf.writeUInt32LE(0x4e4f534a, 16);
  jsonBytes.copy(buf, 20);
  return buf;
}

const nightMarketGraph: SceneNode[] = [
  { id: "street_ground", label: "Wet Street", kind: "object", parentId: null, blenderObjectNames: ["Wet_Road"], description: "Wet asphalt road", sceneRole: "terrain" },
  { id: "diner_stall", label: "Fried Food Stall", kind: "object", parentId: null, blenderObjectNames: ["Diner_Stall"], description: "Open-air yellow awning fried-food stall on left", sceneRole: "subject" },
  { id: "sign_neon_district", label: "Neon District Sign", kind: "part", parentId: "diner_stall", blenderObjectNames: ["Sign_Neon_District"], description: "Pink 霓虹街区 neon sign above left food stall", sceneRole: "subject" },
  { id: "clinic_storefront", label: "Cyber Repair Storefront", kind: "object", parentId: null, blenderObjectNames: ["Clinic_Shop"], description: "Central glass door storefront with purple 义体维修 sign", sceneRole: "subject" },
  { id: "stall_chef", label: "White-Apron Chef", kind: "object", parentId: null, blenderObjectNames: ["Chef_Root"], description: "Male chef in white apron inside food stall", sceneRole: "subject" },
  { id: "woman_grey_dress", label: "Woman in Grey Dress", kind: "object", parentId: null, blenderObjectNames: ["Woman_Root"], description: "Woman in grey dress chatting in foreground circle", sceneRole: "subject" },
  { id: "man_red_polo", label: "Man in Red Polo", kind: "object", parentId: null, blenderObjectNames: ["Man_Polo_Root"], description: "Man in red polo shirt chatting in foreground circle", sceneRole: "subject" },
  { id: "steam_plume", label: "Drain Steam Plume", kind: "object", parentId: null, blenderObjectNames: ["Steam_Vol"], description: "Rising white steam volume from manhole", sceneRole: "volume_effect", status: "effect_only" },
];

test("Task 1: SceneStore.plan requires referenceInventory on >=5-subject reconstructions, blocks distinctIdentity lumping, and enforces prominent element mask checks", async () => {
  const root = mkdtempSync(join(tmpdir(), "v4-inventory-plan-"));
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
    const scene = store.create("生成如图所示的场景", undefined, [
      { local_path: p1, attachmentNumber: 1, label: "Night market corner" },
      { local_path: p2, attachmentNumber: 2, label: "Alley overview" },
    ]);
    await store.settled();

    const baseAssets = [
      { nodeId: "street_ground", kind: "structure" as const, reason: "Continuous road" },
      { nodeId: "diner_stall", kind: "object" as const, reason: "Open food stall" },
      { nodeId: "sign_neon_district", kind: "structure" as const, reason: "Attached neon sign mesh" },
      { nodeId: "clinic_storefront", kind: "object" as const, reason: "Central repair storefront" },
      { nodeId: "stall_chef", kind: "object" as const, reason: "Chef character" },
      { nodeId: "woman_grey_dress", kind: "object" as const, reason: "Grey dress pedestrian" },
      { nodeId: "man_red_polo", kind: "object" as const, reason: "Red polo pedestrian" },
      { nodeId: "steam_plume", kind: "structure" as const, reason: "Volumetric drain steam" },
    ];

    const basePlan = {
      summary: "Night market corner reconstruction",
      criteria: [{ id: "c1", description: "Match night market composition and signage", severity: "blocker" as const }],
      steps: ["Build geometry and align cameras"],
      visualThreshold: 85,
      referenceConsistency: "primary_anchored" as const,
      graph: nightMarketGraph,
      assets: baseAssets,
      referenceAnchors: [
        { id: "a_stall", description: "Left diner stall", targetBox: [0.0, 0.25, 0.35, 0.90] as [number, number, number, number] },
        { id: "a_crowd", description: "Right chatting group", targetBox: [0.55, 0.48, 0.85, 0.92] as [number, number, number, number] },
      ],
      workflow: {
        stages: [
          { name: "geometry" as const, criterionIds: ["c1"], budget: 3 },
          { name: "composition" as const, criterionIds: ["c1"], budget: 3 },
          { name: "final" as const, criterionIds: ["c1"], budget: 2 },
        ],
      },
    };

    // 1. Omitting referenceInventory on >=5-subject reconstruction -> must throw
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      referenceChecks: [
        { id: "r1_stall", kind: "box", reference: "reference", nodeId: "diner_stall", targetBox: [0.0, 0.25, 0.35, 0.90], tolerance: 0.07 },
        { id: "r2_clinic", kind: "box", reference: "reference-2", nodeId: "clinic_storefront", targetBox: [0.35, 0.20, 0.65, 0.85], tolerance: 0.07 },
      ],
    } as unknown as Plan), /referenceInventory/i);

    // 2. Anti-cloning guard: Lumping chef + woman + man (all distinctIdentity: true in same view) into one prototype node -> must throw!
    const lumpedGraph: SceneNode[] = [
      nightMarketGraph[0]!,
      nightMarketGraph[1]!,
      nightMarketGraph[2]!,
      nightMarketGraph[3]!,
      { id: "street_pedestrian", label: "Lumped Pedestrians", kind: "object", parentId: null, blenderObjectNames: ["Ped_Group"], description: "All humans lumped", sceneRole: "subject" },
    ];
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      graph: lumpedGraph,
      assets: [
        baseAssets[0]!,
        baseAssets[1]!,
        baseAssets[2]!,
        baseAssets[3]!,
        { nodeId: "street_pedestrian", kind: "prototype", reason: "Cloned pedestrian model" },
      ],
      referenceInventory: [
        {
          reference: "reference",
          elements: [
            { id: "el_stall", label: "Food stall", layer: "foreground", targetBox: [0.0, 0.25, 0.35, 0.90], visualTraits: "Yellow awning fried counter", nodeId: "diner_stall", distinctIdentity: true },
            { id: "el_sign", label: "Neon District sign", layer: "foreground", targetBox: [0.02, 0.04, 0.32, 0.22], visualTraits: "Pink 霓虹街区 text", nodeId: "sign_neon_district", distinctIdentity: true },
            { id: "el_clinic", label: "Repair shop", layer: "midground", targetBox: [0.38, 0.25, 0.60, 0.82], visualTraits: "Purple 义体维修 door", nodeId: "clinic_storefront", distinctIdentity: true },
            { id: "el_chef", label: "White apron chef", layer: "foreground", targetBox: [0.08, 0.45, 0.20, 0.80], visualTraits: "Chef in white apron", nodeId: "street_pedestrian", distinctIdentity: true },
            { id: "el_woman", label: "Grey dress woman", layer: "foreground", targetBox: [0.64, 0.50, 0.74, 0.90], visualTraits: "Woman in grey dress", nodeId: "street_pedestrian", distinctIdentity: true },
          ],
        },
        {
          reference: "reference-2",
          elements: [
            { id: "el2_clinic", label: "Repair shop", layer: "midground", targetBox: [0.35, 0.20, 0.65, 0.85], visualTraits: "Purple sign", nodeId: "clinic_storefront", distinctIdentity: true },
          ],
        },
      ],
      referenceChecks: [
        { id: "r1_stall", kind: "box", reference: "reference", nodeId: "diner_stall", targetBox: [0.0, 0.25, 0.35, 0.90], tolerance: 0.07 },
        { id: "r2_clinic", kind: "box", reference: "reference-2", nodeId: "clinic_storefront", targetBox: [0.35, 0.20, 0.65, 0.85], tolerance: 0.07 },
      ],
    } as unknown as Plan), /distinctIdentity|separate Scene Graph nodes/i);

    // 3. Prominent foreground/midground element (sign_neon_district, area 0.30*0.18 = 0.054 >= 0.02) missing box/silhouette check -> must throw!
    const completeInventory = [
      {
        reference: "reference" as const,
        elements: [
          { id: "el_road", label: "Wet asphalt", layer: "foreground" as const, targetBox: [0.0, 0.78, 1.0, 1.0] as [number, number, number, number], visualTraits: "Wet reflective asphalt", nodeId: "street_ground" },
          { id: "el_stall", label: "Food stall", layer: "foreground" as const, targetBox: [0.0, 0.25, 0.35, 0.90] as [number, number, number, number], visualTraits: "Yellow awning counter", nodeId: "diner_stall", distinctIdentity: true },
          { id: "el_sign", label: "Neon District sign", layer: "foreground" as const, targetBox: [0.02, 0.04, 0.32, 0.22] as [number, number, number, number], visualTraits: "Pink 霓虹街区 text", nodeId: "sign_neon_district", distinctIdentity: true },
          { id: "el_clinic", label: "Repair shop", layer: "midground" as const, targetBox: [0.38, 0.25, 0.60, 0.82] as [number, number, number, number], visualTraits: "Purple 义体维修 door", nodeId: "clinic_storefront", distinctIdentity: true },
          { id: "el_chef", label: "Chef", layer: "foreground" as const, targetBox: [0.08, 0.45, 0.20, 0.80] as [number, number, number, number], visualTraits: "White apron chef", nodeId: "stall_chef", distinctIdentity: true },
          { id: "el_woman", label: "Woman", layer: "foreground" as const, targetBox: [0.64, 0.50, 0.74, 0.90] as [number, number, number, number], visualTraits: "Grey dress", nodeId: "woman_grey_dress", distinctIdentity: true },
          { id: "el_man", label: "Man", layer: "foreground" as const, targetBox: [0.55, 0.50, 0.64, 0.91] as [number, number, number, number], visualTraits: "Red polo shirt", nodeId: "man_red_polo", distinctIdentity: true },
          { id: "el_steam", label: "Steam", layer: "foreground" as const, targetBox: [0.40, 0.72, 0.55, 0.95] as [number, number, number, number], visualTraits: "White steam plume", nodeId: "steam_plume" },
        ],
      },
      {
        reference: "reference-2" as const,
        elements: [
          { id: "el2_clinic", label: "Repair shop", layer: "midground" as const, targetBox: [0.35, 0.20, 0.65, 0.85] as [number, number, number, number], visualTraits: "Purple 义体维修 sign", nodeId: "clinic_storefront", distinctIdentity: true },
        ],
      },
    ];

    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      referenceInventory: completeInventory,
      referenceChecks: [
        // Missing sign_neon_district, clinic_storefront, stall_chef, woman_grey_dress, man_red_polo on "reference"!
        { id: "r1_stall", kind: "box", reference: "reference", nodeId: "diner_stall", targetBox: [0.0, 0.25, 0.35, 0.90], tolerance: 0.07 },
        { id: "r2_clinic", kind: "box", reference: "reference-2", nodeId: "clinic_storefront", targetBox: [0.35, 0.20, 0.65, 0.85], tolerance: 0.07 },
      ],
    } as unknown as Plan), /sign_neon_district|referenceCheck/i);

    // 4. Complete checks for all prominent non-effect inventory nodes -> succeeds!
    const fullChecks = [
      { id: "r1_road", kind: "silhouette" as const, reference: "reference", nodeId: "street_ground", targetPolygon: [[0, 0.78], [1, 0.78], [1, 1], [0, 1]] as [number, number][], tolerance: 0.25 },
      { id: "r1_stall", kind: "box" as const, reference: "reference", nodeId: "diner_stall", targetBox: [0.0, 0.25, 0.35, 0.90] as [number, number, number, number], tolerance: 0.07 },
      { id: "r1_sign", kind: "box" as const, reference: "reference", nodeId: "sign_neon_district", targetBox: [0.02, 0.04, 0.32, 0.22] as [number, number, number, number], tolerance: 0.07 },
      { id: "r1_clinic", kind: "box" as const, reference: "reference", nodeId: "clinic_storefront", targetBox: [0.38, 0.25, 0.60, 0.82] as [number, number, number, number], tolerance: 0.07 },
      { id: "r1_chef", kind: "box" as const, reference: "reference", nodeId: "stall_chef", targetBox: [0.08, 0.45, 0.20, 0.80] as [number, number, number, number], tolerance: 0.07 },
      { id: "r1_woman", kind: "box" as const, reference: "reference", nodeId: "woman_grey_dress", targetBox: [0.64, 0.50, 0.74, 0.90] as [number, number, number, number], tolerance: 0.07 },
      { id: "r1_man", kind: "box" as const, reference: "reference", nodeId: "man_red_polo", targetBox: [0.55, 0.50, 0.64, 0.91] as [number, number, number, number], tolerance: 0.07 },
      { id: "r2_clinic", kind: "box" as const, reference: "reference-2", nodeId: "clinic_storefront", targetBox: [0.35, 0.20, 0.65, 0.85] as [number, number, number, number], tolerance: 0.07 },
    ];

    const planned = store.plan(scene.id, {
      ...basePlan,
      referenceInventory: completeInventory,
      referenceChecks: fullChecks,
    } as unknown as Plan);
    assert.equal(planned.stage, "edit");

    // 5. Plan Critic reporting unmappedVisualElements while setting coverage.passed=true -> must throw!
    assert.throws(() => store.reviewGraph(scene.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "Checked" })),
      referenceEvidence: [
        { reference: "reference", observation: "Missed crosswalk" },
        { reference: "reference-2", observation: "Checked" },
      ],
      unmappedVisualElements: [{ reference: "reference", element: "Foreground crosswalk stripes" }],
    } as unknown as Parameters<SceneStore["reviewGraph"]>[1]), /unmappedVisualElements|coverage/i);

    // Passing coverage=false with unmappedVisualElements returns scene to planning cleanly!
    const bounced = store.reviewGraph(scene.id, {
      checks: [
        { id: "coverage", passed: false, evidence: "Missing foreground crosswalk stripes" },
        { id: "hierarchy", passed: true, evidence: "ok" },
        { id: "spatial", passed: true, evidence: "ok" },
        { id: "stage_checklists", passed: true, evidence: "ok" },
      ],
      referenceEvidence: [
        { reference: "reference", observation: "Missed crosswalk" },
        { reference: "reference-2", observation: "Checked" },
      ],
      unmappedVisualElements: [{ reference: "reference", element: "Foreground crosswalk stripes" }],
    } as unknown as Parameters<SceneStore["reviewGraph"]>[1]);
    assert.equal(bounced.stage, "planning");
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 2: scene_review enforces nodeChecklist completeness, blocks ghost nodes missing from nodeBounds, gates convergence, and propagates failedNodeIds to recentTrajectory", async () => {
  const root = mkdtempSync(join(tmpdir(), "v4-node-checklist-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const png = new PNG({ width: 32, height: 24 });
    const p1 = join(root, "r1.png");
    writeFileSync(p1, PNG.sync.write(png));

    let includeSignInBounds = false;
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
        const nodeBounds: Record<string, { min: number[]; max: number[]; objectCount: number }> = {
          ground: { min: [-10, -10, 0], max: [10, 10, 0.1], objectCount: 1 },
          stall: { min: [-5, 0, 0], max: [-1, 3, 3.2], objectCount: 1 },
        };
        if (includeSignInBounds) {
          nodeBounds.sign_neon = { min: [-4.5, 0, 3.2], max: [-1.5, 0.3, 4.2], objectCount: 1 };
        }
        return {
          objectCount: includeSignInBounds ? 3 : 2,
          nodeBounds,
          objects: [{ name: "Ground", type: "MESH" }, { name: "Stall", type: "MESH" }],
          camera: "MainCam",
          referenceCaptures: [
            { id: "chk_stall", camera: "MainCam", actualBox: [0.05, 0.30, 0.40, 0.88], objectNames: ["Stall"], samples: [] },
            { id: "chk_sign", camera: "MainCam", actualBox: [0.08, 0.08, 0.36, 0.25], objectNames: ["Sign"], samples: [] },
          ],
        };
      },
    };

    const store = new SceneStore(root, fakeBlender);
    const scene = store.create("生成如图所示的场景", { local_path: p1, attachmentNumber: 1, label: "Primary" });
    await store.settled();

    const graph: SceneNode[] = [
      { id: "ground", label: "Ground", kind: "object", parentId: null, blenderObjectNames: ["Ground"], description: "Ground", sceneRole: "terrain" },
      { id: "stall", label: "Food Stall", kind: "object", parentId: null, blenderObjectNames: ["Stall"], description: "Open counter stall", sceneRole: "subject" },
      { id: "sign_neon", label: "Pink Sign", kind: "part", parentId: "stall", blenderObjectNames: ["Sign"], description: "Pink 霓虹街区 sign", sceneRole: "subject" },
      { id: "steam_fx", label: "Steam", kind: "object", parentId: null, blenderObjectNames: ["Steam"], description: "Steam volume", sceneRole: "volume_effect", status: "effect_only" },
    ];

    store.plan(scene.id, {
      summary: "Stall with neon sign and steam",
      criteria: [{ id: "c1", description: "Stall and sign aligned", severity: "blocker" }],
      steps: ["Build stall and sign"],
      visualThreshold: 85,
      referenceConsistency: "strict_euclidean",
      graph,
      assets: [
        { nodeId: "ground", kind: "structure", reason: "Continuous ground" },
        { nodeId: "stall", kind: "object", reason: "Standalone food stall" },
        { nodeId: "sign_neon", kind: "structure", reason: "Attached sign" },
        { nodeId: "steam_fx", kind: "structure", reason: "Volume steam" },
      ],
      referenceInventory: [
        {
          reference: "reference",
          elements: [
            { id: "e1", label: "Stall", layer: "foreground", targetBox: [0.05, 0.30, 0.40, 0.88], visualTraits: "Yellow awning stall", nodeId: "stall", distinctIdentity: true },
            { id: "e2", label: "Pink Sign", layer: "foreground", targetBox: [0.08, 0.08, 0.36, 0.25], visualTraits: "Pink 霓虹街区 above stall", nodeId: "sign_neon", distinctIdentity: true },
          ],
        },
      ],
      referenceAnchors: [
        { id: "a1", description: "Stall", targetBox: [0.05, 0.30, 0.40, 0.88] },
        { id: "a2", description: "Sign", targetBox: [0.08, 0.08, 0.36, 0.25] },
      ],
      referenceChecks: [
        { id: "chk_stall", kind: "box", reference: "reference", nodeId: "stall", targetBox: [0.05, 0.30, 0.40, 0.88], tolerance: 0.06 },
        { id: "chk_sign", kind: "box", reference: "reference", nodeId: "sign_neon", targetBox: [0.08, 0.08, 0.36, 0.25], tolerance: 0.06 },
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
      referenceEvidence: [{ reference: "reference", observation: "ok" }],
    });
    store.recordAsset(scene.id, {
      nodeId: "stall",
      providers: [],
      evidence: "Unit test procedural stall",
      discovery: { tools: "Checked MCP catalog: none", skills: "Checked Skill catalog: none" },
    });

    store.edit(scene.id, "pass");
    await store.settled();

    const baseReview = {
      iteration: 1,
      inspectionId: scene.inspection!.id,
      criteria: [{ id: "c1", passed: true, evidence: "Built" }],
      referenceEvidence: [{ reference: "reference", observation: "Sign missing", matches: true }],
      observations: [{
        criterionId: "c1", nodeId: "stall", referenceView: "reference", target: "Stall + Sign", actual: "Missing sign",
        evidence: "Render", sceneEvidence: "nodeBounds",
      }],
      visualScore: 90,
      regressions: [],
      repairable: true,
      nextAction: "Build missing sign_neon mesh",
    };

    // 1. Omitting nodeChecklist on inventory-backed plan -> must throw!
    assert.throws(() => store.review(scene.id, baseReview), /nodeChecklist/i);

    // 2. Claiming sign_neon passed=true when sign_neon has NO geometry in inspection.summary.nodeBounds -> must throw!
    assert.throws(() => store.review(scene.id, {
      ...baseReview,
      nodeChecklist: [
        { nodeId: "ground", passed: true, evidence: "Ground mesh present" },
        { nodeId: "stall", passed: true, evidence: "Stall mesh present" },
        { nodeId: "sign_neon", passed: true, evidence: "Hallucinated sign!" },
      ],
    } as unknown as Parameters<SceneStore["review"]>[1]), /sign_neon.*nodeBounds|no visible/i);

    // 3. Honest nodeChecklist marking sign_neon passed=false -> blocks geometry exit & records failedNodeIds in recentTrajectory!
    store.review(scene.id, {
      ...baseReview,
      nodeChecklist: [
        { nodeId: "ground", passed: true, evidence: "Ground mesh present" },
        { nodeId: "stall", passed: true, evidence: "Stall mesh present" },
        { nodeId: "sign_neon", passed: false, evidence: "Sign mesh unbuilt", correction: "Build Sign mesh above stall at Z=3.2..4.2m" },
      ],
    } as unknown as Parameters<SceneStore["review"]>[1]);
    assert.equal(scene.stage, "edit", "Failed nodeChecklist item must block stage exit and loop back to edit!");
    assert.equal(scene.workflowIndex, 0, "Must remain in geometry stage");
    assert.deepEqual(scene.remainingGaps, ["node:sign_neon"]);
    const snap = store.snapshot(scene, "http://127.0.0.1:9999");
    const traj = snap.recentTrajectory as { failedNodeIds?: string[] }[];
    assert.deepEqual(traj[0]?.failedNodeIds, ["sign_neon"]);

    // Continue geometry, build sign_neon so nodeBounds includes it -> advances to composition!
    includeSignInBounds = true;
    store.edit(scene.id, "pass");
    await store.settled();
    store.review(scene.id, {
      ...baseReview,
      iteration: 2,
      inspectionId: scene.inspection!.id,
      nodeChecklist: [
        { nodeId: "ground", passed: true, evidence: "Ground mesh present" },
        { nodeId: "stall", passed: true, evidence: "Stall mesh present" },
        { nodeId: "sign_neon", passed: true, evidence: "Pink 霓虹街区 sign mounted above stall" },
      ],
    } as unknown as Parameters<SceneStore["review"]>[1]);
    assert.equal(store.workflowState(scene).phase, "composition");
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 3: writeGraphExport requireCompleteGraph rejects unbuilt planned nodes, and MCP tool schemas pass checkSceneTools without tuples", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-export-guard-"));
  try {
    const outDir = join(dir, "artifacts", "1");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(dir, "best.blend"), "BLEND");
    writeFileSync(join(dir, "best.png"), PNG.sync.write(new PNG({ width: 8, height: 8 })));
    writeFileSync(join(outDir, "final.glb"), buildGlbWithNodeExtras([
      { name: "Stall", sceneNodeId: "stall", hasMesh: true },
      { name: "MainCam", hasMesh: false },
    ]));
    // Rewrite MainCam node with camera index 0
    const raw = JSON.parse(JSON.stringify({
      asset: { version: "2.0" },
      cameras: [{ type: "perspective", perspective: { yfov: 0.8, znear: 0.1 } }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [
        { name: "Stall", mesh: 0, extras: { scene_node_id: "stall" } },
        { name: "MainCam", camera: 0 },
      ],
    }));
    let jsonText = JSON.stringify(raw);
    while (Buffer.byteLength(jsonText, "utf8") % 4 !== 0) jsonText += " ";
    const jb = Buffer.from(jsonText, "utf8");
    const glbBuf = Buffer.alloc(20 + jb.length);
    glbBuf.write("glTF", 0, 4, "ascii");
    glbBuf.writeUInt32LE(2, 4);
    glbBuf.writeUInt32LE(glbBuf.length, 8);
    glbBuf.writeUInt32LE(jb.length, 12);
    glbBuf.writeUInt32LE(0x4e4f534a, 16);
    jb.copy(glbBuf, 20);
    writeFileSync(join(outDir, "final.glb"), glbBuf);
    writeFileSync(join(outDir, "render-profile.json"), JSON.stringify({
      previewMode: "appearance",
      camera: { name: "MainCam" },
      lights: [],
    }));

    // Node "unbuilt_sign" left at default status="planned" (NOT "built"):
    const graphWithGhost: SceneNode[] = [
      { id: "stall", label: "Stall", kind: "object", parentId: null, blenderObjectNames: ["Stall"], description: "Stall", status: "built" },
      { id: "unbuilt_sign", label: "Sign", kind: "part", parentId: "stall", blenderObjectNames: ["Sign"], description: "Ghost sign", status: "planned" },
    ];

    // Legacy mode (requireCompleteGraph = false) allows planned node, whereas requireCompleteGraph = true rejects it!
    writeGraphExport(outDir, 1, graphWithGhost, "completed", [], undefined, dir, [], [], false);
    assert.throws(
      () => writeGraphExport(outDir, 1, graphWithGhost, "completed", [], undefined, dir, [], [], true),
      /unbuilt_sign/i,
    );

    // Verify MCP server schemas pass checkSceneTools (no tuple schemas!) and accept JSON-encoded strings for referenceInventory & nodeChecklist
    const store = new SceneStore(dir);
    const server = createMcpServer(store, "http://127.0.0.1:9999");
    const client = new Client({ name: "v4-schema-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const { tools } = await client.listTools();
    checkSceneTools(tools);
    await client.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Task 4: Multi-instance prototype nodes require distinct objectName mask checks, snapshot exposes expectedChecklistNodeIds, and failed referenceChecks block nodeChecklist pass", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uni-v4-proto-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = dir;
  try {
    const png = new PNG({ width: 16, height: 16 });
    const ref1 = join(dir, "ref.png");
    writeFileSync(ref1, PNG.sync.write(png));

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
        return {
          objectCount: 3,
          nodeBounds: {
            ground: { min: [-20, -20, 0], max: [20, 20, 0.1], objectCount: 1 },
            tower_proto: { min: [-8, 0, 0], max: [8, 4, 25], objectCount: 2 },
          },
          objects: [{ name: "Ground", type: "MESH" }, { name: "Tower_Left", type: "MESH" }, { name: "Tower_Right", type: "MESH" }],
          camera: "MainCam",
          referenceCaptures: [
            { id: "chk_tw_l", camera: "MainCam", actualBox: [0.70, 0.10, 0.90, 0.90], objectNames: ["Tower_Left"], samples: [] },
            { id: "chk_tw_r", camera: "MainCam", actualBox: [0.70, 0.10, 0.92, 0.90], objectNames: ["Tower_Right"], samples: [] },
          ],
        };
      },
    };

    const store = new SceneStore(dir, fakeBlender);
    const scene = store.create("Build twin towers with market holon", { local_path: ref1, attachmentNumber: 1, label: "Main" });
    await store.settled();

    const graph: SceneNode[] = [
      { id: "ground", label: "Ground", kind: "object", parentId: null, blenderObjectNames: ["Ground"], description: "Ground", sceneRole: "terrain" },
      { id: "tower_proto", label: "Twin Towers", kind: "object", parentId: null, blenderObjectNames: ["Tower_Left", "Tower_Right"], description: "Repeated tower prototype", sceneRole: "scatter_layer" },
      { id: "market_zone", label: "Market Holon", kind: "group", parentId: null, blenderObjectNames: [], description: "Delegated market district" },
      { id: "market_stall", label: "Delegated Stall", kind: "object", parentId: "market_zone", blenderObjectNames: ["Delegated_Stall"], description: "Inside holon", sceneRole: "subject" },
    ];

    const basePlan = {
      summary: "Twin towers and market holon",
      criteria: [{ id: "c1", description: "Towers aligned", severity: "blocker" as const }],
      steps: ["Place towers and substrate"],
      visualThreshold: 85,
      referenceConsistency: "strict_euclidean" as const,
      graph,
      holons: [
        {
          holonId: "market_holon",
          nodeId: "market_zone",
          summary: "Market sub-scene",
          worldBounds: { min: [-10, -10, 0] as [number, number, number], max: [10, 10, 8] as [number, number, number] },
          localOrigin: [0, 0, 0] as [number, number, number],
        },
      ],
      assets: [
        { nodeId: "ground", kind: "structure" as const, reason: "Ground" },
        { nodeId: "tower_proto", kind: "prototype" as const, reason: "Identical twin towers" },
        { nodeId: "market_zone", kind: "holon" as const, reason: "Delegated holon" },
      ],
      referenceInventory: [
        {
          reference: "reference" as const,
          elements: [
            { id: "tw_l", label: "Left Tower", layer: "midground" as const, targetBox: [0.08, 0.10, 0.28, 0.90] as [number, number, number, number], visualTraits: "Identical glass spire", nodeId: "tower_proto", distinctIdentity: false },
            { id: "tw_r", label: "Right Tower", layer: "midground" as const, targetBox: [0.70, 0.10, 0.92, 0.90] as [number, number, number, number], visualTraits: "Identical glass spire", nodeId: "tower_proto", distinctIdentity: false },
            { id: "mkt", label: "Market Zone", layer: "foreground" as const, targetBox: [0.30, 0.55, 0.68, 0.95] as [number, number, number, number], visualTraits: "Dense street market", nodeId: "market_zone" },
          ],
        },
      ],
      referenceAnchors: [
        { id: "a1", description: "Left tower", targetBox: [0.08, 0.10, 0.28, 0.90] as [number, number, number, number] },
        { id: "a2", description: "Right tower", targetBox: [0.70, 0.10, 0.92, 0.90] as [number, number, number, number] },
      ],
      workflow: {
        stages: [
          { name: "geometry" as const, criterionIds: ["c1"], budget: 3 },
          { name: "composition" as const, criterionIds: ["c1"], budget: 3 },
          { name: "final" as const, criterionIds: ["c1"], budget: 2 },
        ],
      },
    };

    // 1. Single union box check without distinct objectName targets for 2 prominent instances -> rejected!
    assert.throws(
      () =>
        store.plan(scene.id, {
          ...basePlan,
          referenceChecks: [
            { id: "chk_union", kind: "box", reference: "reference", nodeId: "tower_proto", targetBox: [0.08, 0.10, 0.92, 0.90], tolerance: 0.08 },
          ],
        }),
      /objectName/i,
    );

    // 2. Two distinct objectName checks -> accepted!
    store.plan(scene.id, {
      ...basePlan,
      referenceChecks: [
        { id: "chk_tw_l", kind: "box", reference: "reference", nodeId: "tower_proto", objectName: "Tower_Left", targetBox: [0.08, 0.10, 0.28, 0.90], tolerance: 0.06 },
        { id: "chk_tw_r", kind: "box", reference: "reference", nodeId: "tower_proto", objectName: "Tower_Right", targetBox: [0.70, 0.10, 0.92, 0.90], tolerance: 0.06 },
      ],
    });

    // 3. Snapshot exposes expectedChecklistNodeIds excluding un-assembled holon child "market_stall"
    const snapBefore = store.snapshot(store.get(scene.id), "http://127.0.0.1:9999");
    assert.deepEqual(snapBefore.expectedChecklistNodeIds, ["ground", "tower_proto"]);

    store.reviewGraph(scene.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "ok" })),
      referenceEvidence: [{ reference: "reference", observation: "ok" }],
    });
    store.recordAsset(scene.id, {
      nodeId: "tower_proto",
      providers: [],
      evidence: "Unit test prototype",
      discovery: { tools: "none", skills: "none" },
    });
    store.edit(scene.id, "print('build twin towers')");
    await store.settled();
    const sEdit = store.get(scene.id);

    // 4. Tower_Left has severe box error (0.62 > max(2*0.06, 0.18)=0.18 in geometry), so marking tower_proto passed=true is rejected!
    assert.throws(
      () =>
        store.review(scene.id, {
          iteration: 1,
          inspectionId: sEdit.inspection!.id,
          criteria: [{ id: "c1", passed: true, evidence: "ok" }],
          observations: [{ criterionId: "c1", nodeId: "tower_proto", referenceView: "reference", target: "t", actual: "a", evidence: "e", sceneEvidence: "s" }],
          referenceEvidence: [{ reference: "reference", observation: "ok", matches: true }],
          nodeChecklist: [
            { nodeId: "ground", passed: true, evidence: "Ground ok" },
            { nodeId: "tower_proto", passed: true, evidence: "Claiming towers ok despite failed referenceCheck" },
          ],
          visualScore: 88,
          regressions: [],
          repairable: true,
          nextAction: "none",
        }),
      /tower_proto.*referenceChecks/i,
    );
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(dir, { recursive: true, force: true });
  }
});
