import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { checkSceneTools } from "../scripts/check-mcp-tools.js";
import { createMcpServer } from "../src/service/server.js";
import { SceneStore, type Plan, type SceneNode } from "../src/service/store.js";
import { measureReferenceChecks, type ReferenceCapture, type ReferenceCheck } from "../src/service/reference-checks.js";
import { referenceCamerasCode, texturedReferenceRendersCode } from "../src/service/blender.js";
import type { BlenderExecutor } from "../src/service/blender-pool.js";

function buildValidGlbBuffer(meshCount = 1): Buffer {
  const jsonObj = {
    asset: { version: "2.0" },
    meshes: Array.from({ length: meshCount }, () => ({
      primitives: [{ attributes: { POSITION: 0 } }],
    })),
    nodes: Array.from({ length: meshCount }, (_, idx) => ({ mesh: idx })),
  };
  let jsonText = JSON.stringify(jsonObj);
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

test("Task 1: Four-way topology asset routing blocks architecture in single-mesh Provider, enforces sub-parts + silhouette on large procedural_architecture, and allows procedural_scatter without Provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "v5-routing-plan-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const png = new PNG({ width: 64, height: 36 });
    const p1 = join(root, "ref1.png"), p2 = join(root, "ref2.png");
    writeFileSync(p1, PNG.sync.write(png));
    writeFileSync(p2, PNG.sync.write(png));

    let lastExecutedCode = "";
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        lastExecutedCode = code;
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
        return { objectCount: 5, objects: [], camera: "Reference Camera 1", referenceCaptures: [] };
      },
    };

    const store = new SceneStore(root, fakeBlender);
    const scene = store.create("制作如图场景", undefined, [
      { local_path: p1, attachmentNumber: 1, label: "Primary meadow view" },
      { local_path: p2, attachmentNumber: 2, label: "Close castle slope view" },
    ]);
    await store.settled();

    const graphWithSubparts: SceneNode[] = [
      { id: "meadow_terrain", label: "Terrain", kind: "object", parentId: null, blenderObjectNames: ["Meadow_Terrain"], description: "Ridged hillside", sceneRole: "terrain" },
      { id: "castle_complex", label: "Stone Citadel", kind: "object", parentId: null, blenderObjectNames: ["Castle_Curtain_Wall"], description: "Multi-tier stone citadel", sceneRole: "architecture" as unknown as SceneNode["sceneRole"] },
      { id: "castle_keep_spires", label: "Central Keep & Spires", kind: "part", parentId: "castle_complex", blenderObjectNames: ["Castle_Keep"], description: "Tall central square keep and orange conical spires", sceneRole: "architecture" as unknown as SceneNode["sceneRole"] },
      { id: "knight_rider", label: "Armored Knight on Horse", kind: "object", parentId: null, blenderObjectNames: ["Knight_Root"], description: "Hero organic character", sceneRole: "subject" },
      { id: "hillside_trees", label: "Broadleaf Trees", kind: "object", parentId: null, blenderObjectNames: ["Tree_Inst_01"], description: "Midground tree prototypes", sceneRole: "scatter_layer" },
      { id: "wildflower_carpet", label: "Dense Wildflower Meadow", kind: "object", parentId: null, blenderObjectNames: ["Flower_GeoNodes"], description: "High-density procedural grass and wildflowers", sceneRole: "scatter_layer" },
    ];

    const inventory = [
      {
        reference: "reference" as const,
        elements: [
          { id: "e_terrain", label: "Hillside", layer: "midground" as const, targetBox: [0, 0.38, 1, 1] as [number, number, number, number], visualTraits: "Rocky green hill", nodeId: "meadow_terrain" },
          { id: "e_castle", label: "Stone Citadel Walls", layer: "midground" as const, targetBox: [0.20, 0.24, 0.68, 0.54] as [number, number, number, number], visualTraits: "Crenelated stone walls, twin arches, round corner towers", nodeId: "castle_complex", distinctIdentity: true },
          { id: "e_keep", label: "Central Keep Spires", layer: "midground" as const, targetBox: [0.32, 0.14, 0.58, 0.34] as [number, number, number, number], visualTraits: "Square central tower with steep orange roof", nodeId: "castle_keep_spires", distinctIdentity: true },
          { id: "e_knight", label: "Knight", layer: "foreground" as const, targetBox: [0.42, 0.66, 0.50, 0.86] as [number, number, number, number], visualTraits: "Silver armored knight", nodeId: "knight_rider", distinctIdentity: true },
          { id: "e_trees", label: "Trees", layer: "midground" as const, targetBox: [0.18, 0.46, 0.80, 0.60] as [number, number, number, number], visualTraits: "Rounded green trees", nodeId: "hillside_trees" },
          { id: "e_flowers", label: "Wildflowers", layer: "foreground" as const, targetBox: [0, 0.70, 0.96, 1] as [number, number, number, number], visualTraits: "Dense colorful meadow flowers", nodeId: "wildflower_carpet" },
        ],
      },
      {
        reference: "reference-2" as const,
        elements: [
          { id: "e2_castle", label: "Citadel South Wall", layer: "midground" as const, targetBox: [0.02, 0.12, 0.82, 0.72] as [number, number, number, number], visualTraits: "Stone wall and towers", nodeId: "castle_complex", distinctIdentity: true },
        ],
      },
    ];

    const basePlan = {
      summary: "Open-world stone citadel and flower meadow",
      criteria: [{ id: "c1", description: "Match architecture silhouette and meadow layout", severity: "blocker" as const }],
      steps: ["Build terrain, procedural architecture, scatter, and hero character"],
      visualThreshold: 85,
      referenceConsistency: "primary_anchored" as const,
      referenceAnchors: [
        { id: "a_castle", description: "Citadel", targetBox: [0.20, 0.14, 0.68, 0.54] as [number, number, number, number] },
        { id: "a_meadow", description: "Meadow", targetBox: [0.0, 0.68, 0.96, 1.0] as [number, number, number, number] },
      ],
      workflow: {
        stages: [
          { name: "geometry" as const, criterionIds: ["c1"], budget: 3 },
          { name: "composition" as const, criterionIds: ["c1"], budget: 3 },
          { name: "final" as const, criterionIds: ["c1"], budget: 2 },
        ],
      },
    };

    const validChecks: ReferenceCheck[] = [
      { id: "r1_terrain_sil", kind: "silhouette", reference: "reference", nodeId: "meadow_terrain", targetPolygon: [[0, 0.38], [0.45, 0.52], [1, 0.44], [1, 1], [0, 1]], tolerance: 0.22 },
      { id: "r1_castle_sil", kind: "silhouette", reference: "reference", nodeId: "castle_complex", targetPolygon: [[0.20, 0.54], [0.20, 0.28], [0.45, 0.24], [0.68, 0.30], [0.68, 0.54]], tolerance: 0.22 },
      { id: "r1_keep_sil", kind: "silhouette", reference: "reference", nodeId: "castle_keep_spires", targetPolygon: [[0.32, 0.34], [0.45, 0.14], [0.58, 0.34], [0.45, 0.34]], tolerance: 0.24 },
      { id: "r1_knight_box", kind: "box", reference: "reference", nodeId: "knight_rider", targetBox: [0.42, 0.66, 0.50, 0.86], tolerance: 0.06 },
      { id: "r1_trees_box", kind: "box", reference: "reference", nodeId: "hillside_trees", targetBox: [0.18, 0.46, 0.80, 0.60], tolerance: 0.08 },
      { id: "r1_flowers_box", kind: "box", reference: "reference", nodeId: "wildflower_carpet", targetBox: [0, 0.70, 0.96, 1], tolerance: 0.08 },
      { id: "r2_castle_sil", kind: "silhouette", reference: "reference-2", nodeId: "castle_complex", targetPolygon: [[0.02, 0.72], [0.02, 0.24], [0.45, 0.12], [0.82, 0.30], [0.82, 0.72]], tolerance: 0.25 },
    ];

    // 1a. Stuffing an architecture node into kind="object" (single-mesh 3D Provider) -> MUST throw!
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      graph: graphWithSubparts,
      referenceInventory: inventory,
      referenceChecks: validChecks,
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Terrain" },
        { nodeId: "castle_complex", kind: "object", reason: "Trying to stuff whole castle into one Provider GLB" },
        { nodeId: "castle_keep_spires", kind: "procedural_architecture" as unknown as "structure", reason: "Keep" },
        { nodeId: "knight_rider", kind: "object", reason: "Character" },
        { nodeId: "hillside_trees", kind: "prototype", reason: "Tree prototype" },
        { nodeId: "wildflower_carpet", kind: "procedural_scatter" as unknown as "structure", reason: "Dense procedural flowers" },
      ],
    } as unknown as Plan), /procedural_architecture|architecture/i);

    // 1b. Large primary procedural_architecture (box area 0.48*0.30 = 0.144 >= 0.08) with ZERO sub-part nodes and not in a holon -> MUST throw!
    const monolithicGraph = graphWithSubparts.filter((n) => n.id !== "castle_keep_spires");
    const monolithicInv = [
      { reference: "reference" as const, elements: inventory[0]!.elements.filter((e) => e.id !== "e_keep") },
      inventory[1]!,
    ];
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      graph: monolithicGraph,
      referenceInventory: monolithicInv,
      referenceChecks: validChecks.filter((c) => c.id !== "r1_keep_sil"),
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Terrain" },
        { nodeId: "castle_complex", kind: "procedural_architecture" as unknown as "structure", reason: "Monolithic flat castle node" },
        { nodeId: "knight_rider", kind: "object", reason: "Character" },
        { nodeId: "hillside_trees", kind: "prototype", reason: "Tree prototype" },
        { nodeId: "wildflower_carpet", kind: "procedural_scatter" as unknown as "structure", reason: "Dense procedural flowers" },
      ],
    } as unknown as Plan), /sub-part|part|decompose|holon/i);

    // 1c. Prominent procedural_architecture using ONLY kind="box" on primary "reference" (omitting silhouette IoU) -> MUST throw!
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      graph: graphWithSubparts,
      referenceInventory: inventory,
      referenceChecks: validChecks.map((c) => c.id === "r1_castle_sil"
        ? { id: "r1_castle_box_only", kind: "box" as const, reference: "reference", nodeId: "castle_complex", targetBox: [0.20, 0.24, 0.68, 0.54] as [number, number, number, number], tolerance: 0.07 }
        : c),
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Terrain" },
        { nodeId: "castle_complex", kind: "procedural_architecture" as unknown as "structure", reason: "Citadel walls & towers" },
        { nodeId: "castle_keep_spires", kind: "procedural_architecture" as unknown as "structure", reason: "Central keep & spires" },
        { nodeId: "knight_rider", kind: "object", reason: "Character" },
        { nodeId: "hillside_trees", kind: "prototype", reason: "Tree prototype" },
        { nodeId: "wildflower_carpet", kind: "procedural_scatter" as unknown as "structure", reason: "Dense procedural flowers" },
      ],
    } as unknown as Plan), /silhouette.*castle_complex|castle_complex.*silhouette/i);

    // 1d. procedural_scatter used on non-scatter_layer node -> MUST throw!
    assert.throws(() => store.plan(scene.id, {
      ...basePlan,
      graph: graphWithSubparts,
      referenceInventory: inventory,
      referenceChecks: validChecks,
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Terrain" },
        { nodeId: "castle_complex", kind: "procedural_architecture" as unknown as "structure", reason: "Citadel" },
        { nodeId: "castle_keep_spires", kind: "procedural_architecture" as unknown as "structure", reason: "Keep" },
        { nodeId: "knight_rider", kind: "procedural_scatter" as unknown as "object", reason: "Misclassified hero character" },
        { nodeId: "hillside_trees", kind: "prototype", reason: "Tree prototype" },
        { nodeId: "wildflower_carpet", kind: "procedural_scatter" as unknown as "structure", reason: "Flowers" },
      ],
    } as unknown as Plan), /procedural_scatter.*scatter_layer/i);

    // 1e. Valid 4-way routed plan succeeds and ONLY requires scene_asset_strategy for knight_rider (object) and hillside_trees (prototype)!
    const planned = store.plan(scene.id, {
      ...basePlan,
      graph: graphWithSubparts,
      referenceInventory: inventory,
      referenceChecks: validChecks,
      assets: [
        { nodeId: "meadow_terrain", kind: "structure", reason: "Continuous ridged terrain" },
        { nodeId: "castle_complex", kind: "procedural_architecture" as unknown as "structure", reason: "Multi-tier procedural stone walls, arches, and corner towers" },
        { nodeId: "castle_keep_spires", kind: "procedural_architecture" as unknown as "structure", reason: "Procedural central keep and conical spires" },
        { nodeId: "knight_rider", kind: "object", reason: "Organic character via 3D Provider" },
        { nodeId: "hillside_trees", kind: "prototype", reason: "Broadleaf tree prototype via 3D Provider" },
        { nodeId: "wildflower_carpet", kind: "procedural_scatter" as unknown as "structure", reason: "Blender Geometry Nodes dense grass & wildflower scatter" },
      ],
    } as unknown as Plan);
    assert.equal(planned.stage, "edit");

    store.reviewGraph(scene.id, {
      checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map((id) => ({ id, passed: true, evidence: "ok" })),
      referenceEvidence: [
        { reference: "reference", observation: "ok" },
        { reference: "reference-2", observation: "ok" },
      ],
    });

    // Task 2: Provider referenceCrop enforcement on inventory-backed scenes!
    const inputsDir = store.path(scene, "inputs");
    mkdirSync(inputsDir, { recursive: true });
    const knightGlb = join(inputsDir, "knight.glb");
    const treeGlb = join(inputsDir, "tree.glb");
    const validKnightCrop = join(inputsDir, "knight-crop.png");
    const validTreeCrop = join(inputsDir, "tree-crop.png");
    const fakeTxt = join(inputsDir, "not-an-image.txt");
    writeFileSync(knightGlb, buildValidGlbBuffer(1));
    writeFileSync(treeGlb, buildValidGlbBuffer(1));
    writeFileSync(validKnightCrop, PNG.sync.write(new PNG({ width: 16, height: 16 })));
    writeFileSync(validTreeCrop, PNG.sync.write(new PNG({ width: 16, height: 16 })));
    writeFileSync(fakeTxt, "not image bytes");

    // 2a. Omitting referenceCrop when recording a Provider GLB on an inventory-backed reference scene -> MUST throw!
    assert.throws(() => store.recordAsset(scene.id, {
      nodeId: "knight_rider",
      providers: ["canova"],
      provider: "canova",
      taskId: "task_knight_1",
      artifactPath: knightGlb,
      evidence: "Text-to-image hallucinated asset without cropping reference!",
    }), /referenceCrop/i);

    // 2b. Supplying a non-image file or mismatched cropBox unrelated to referenceInventory targetBox [0.42, 0.66, 0.50, 0.86] -> MUST throw!
    assert.throws(() => store.recordAsset(scene.id, {
      nodeId: "knight_rider",
      providers: ["canova"],
      provider: "canova",
      taskId: "task_knight_1",
      artifactPath: knightGlb,
      evidence: "Invalid crop file",
      referenceCrop: { sourceReference: "reference", cropBox: [0.40, 0.64, 0.52, 0.88], cropPath: fakeTxt },
    } as unknown as Parameters<SceneStore["recordAsset"]>[1]), /image|PNG|JPEG|WebP/i);

    assert.throws(() => store.recordAsset(scene.id, {
      nodeId: "knight_rider",
      providers: ["canova"],
      provider: "canova",
      taskId: "task_knight_1",
      artifactPath: knightGlb,
      evidence: "Disjoint crop box from top-left sky",
      referenceCrop: { sourceReference: "reference", cropBox: [0.0, 0.0, 0.15, 0.15], cropPath: validKnightCrop },
    } as unknown as Parameters<SceneStore["recordAsset"]>[1]), /overlap|targetBox|referenceCrop/i);

    // 2c. Valid referenceCrop matching inventory targetBox succeeds for both knight_rider & hillside_trees; procedural_architecture & procedural_scatter need NO Provider strategy!
    store.recordAsset(scene.id, {
      nodeId: "knight_rider",
      providers: ["canova"],
      provider: "canova",
      taskId: "task_knight_1",
      artifactPath: knightGlb,
      evidence: "Cropped knight from primary reference and generated GLB",
      referenceCrop: { sourceReference: "reference", cropBox: [0.40, 0.64, 0.52, 0.88], cropPath: validKnightCrop },
    } as unknown as Parameters<SceneStore["recordAsset"]>[1]);

    store.recordAsset(scene.id, {
      nodeId: "hillside_trees",
      providers: ["canova"],
      provider: "canova",
      taskId: "task_tree_1",
      artifactPath: treeGlb,
      evidence: "Cropped broadleaf tree from primary reference and generated prototype GLB",
      referenceCrop: { sourceReference: "reference", cropBox: [0.20, 0.46, 0.35, 0.60], cropPath: validTreeCrop },
    } as unknown as Parameters<SceneStore["recordAsset"]>[1]);

    store.edit(scene.id, "# Build full scene");
    await store.settled();

    // Task 4 assertions on generated inline Blender guards:
    assert.ok(lastExecutedCode.includes("Provider asset scale distortion"), "edit must guard against anisotropic stretching of Provider GLBs");
    assert.ok(lastExecutedCode.includes("Procedural architecture detail violation"), "edit must guard against bare primitive boxes on procedural_architecture");
    assert.ok(lastExecutedCode.includes("Terrain detail violation"), "edit must guard against smooth low-frequency Gaussian mounds on large-scale terrain");
    assert.ok(lastExecutedCode.includes("Camera intrinsics violation"), "edit must guard against excessive camera shift_x/shift_y manipulation");
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 3: measureReferenceChecks detects terrain occlusion burying subjects in both silhouette and box checks", () => {
  const checks: ReferenceCheck[] = [
    {
      id: "castle_sil",
      kind: "silhouette",
      reference: "reference",
      nodeId: "castle_complex",
      targetPolygon: [[0.20, 0.54], [0.20, 0.20], [0.68, 0.20], [0.68, 0.54]],
      tolerance: 0.35,
    },
    {
      id: "castle_close_box",
      kind: "box",
      reference: "reference-2",
      nodeId: "castle_complex",
      targetBox: [0.02, 0.10, 0.80, 0.73],
      tolerance: 0.25,
    },
  ];

  // Even if numerical tolerance is generous, heavy foreground terrain covering the subject's target silhouette/lower box MUST fail!
  const occludedCaptures = [
    {
      id: "castle_sil",
      camera: "Reference Camera 1",
      iou: 0.72, // 1 - 0.72 = 0.28 <= 0.35 would otherwise pass!
      actualBox: [0.20, 0.20, 0.68, 0.42],
      terrainOcclusion: 0.31, // 31% of target castle silhouette covered by foreground hill!
      objectNames: ["Castle_Curtain_Wall"],
      samples: [],
    },
    {
      id: "castle_close_box",
      camera: "Reference Camera 2",
      actualBox: [0.02, 0.10, 0.80, 0.52], // maxError = 0.21 <= 0.25 would otherwise pass!
      lowerTerrainOcclusion: 0.78, // 78% of the missing [0.52..0.73] lower castle zone is blocked by Meadow_Terrain!
      objectNames: ["Castle_Curtain_Wall"],
      samples: [],
    },
  ] as unknown as ReferenceCapture[];

  const measured = measureReferenceChecks(checks, occludedCaptures);
  assert.equal(measured[0]!.status, "failed");
  assert.match(measured[0]!.reason ?? "", /Terrain occlusion violation/i);
  assert.equal(measured[1]!.status, "failed");
  assert.match(measured[1]!.reason ?? "", /Terrain occlusion violation/i);
});

test("Task 4: referenceCamerasCode guards shift_x/shift_y, texturedReferenceRendersCode resolves linked procedural node colors, and MCP schemas pass checkSceneTools", async () => {
  const camCode = referenceCamerasCode(["Reference Camera 1", "Reference Camera 2"]);
  assert.ok(
    camCode.includes("shift_x") && camCode.includes("shift_y") && camCode.includes("Camera intrinsics violation"),
    "referenceCamerasCode must guard shift_x/shift_y and lens intrinsics",
  );

  const texCode = texturedReferenceRendersCode([{ cameraName: "Reference Camera 1", image: "/tmp/r.png", output: "/tmp/o.png" }]);
  assert.ok(texCode.includes("VALTORGB") && texCode.includes("TEX_IMAGE"), "texturedReferenceRendersCode must resolve linked procedural node colors when no image texture is bound");

  const root = mkdtempSync(join(tmpdir(), "v5-mcp-schema-"));
  try {
    const fakeBlender: BlenderExecutor = { async execute() { return { objectCount: 0, objects: [] }; } };
    const store = new SceneStore(root, fakeBlender);
    const server = createMcpServer(store, "http://127.0.0.1:9999");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v5-schema-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      checkSceneTools(listed.tools);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
