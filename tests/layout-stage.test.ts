import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { validStageOrder } from "../src/service/appearance-workflow.js";
import { SceneStore } from "../src/service/store.js";
import { BlenderClient } from "../src/service/blender.js";

function createTinyPng(path: string): void {
  // Minimal valid 1x1 RGB PNG
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
    "0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082",
    "hex",
  );
  writeFileSync(path, png);
}

test("validStageOrder accepts layout -> geometry -> composition and preserves legacy geometry-first plans", () => {
  assert.equal(validStageOrder(["layout", "geometry", "composition", "materials_base", "lighting_base", "appearance", "final"]), true);
  assert.equal(validStageOrder(["layout", "geometry", "composition", "materials", "lighting", "final"]), true);
  assert.equal(validStageOrder(["layout", "geometry", "composition", "final"]), true);
  assert.equal(validStageOrder(["geometry", "composition", "materials_base", "lighting_base", "appearance", "final"]), true);
  assert.equal(validStageOrder(["geometry", "layout", "composition", "final"]), false);
});

async function waitIdle(store: SceneStore, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const s = store.get(id);
    if (!s.job || !["queued", "running"].includes(s.job.status)) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for scene job to become idle.");
}

test("layout stage builds proxies without provider GLB resolution, records layoutAnchors, injects them into geometry, and auto-advances to geometry", async () => {
  const root = mkdtempSync(join(tmpdir(), "uni-layout-stage-"));
  const refPath = join(root, "ref.png");
  createTinyPng(refPath);

  const executedScripts: string[] = [];
  class FakeBlender extends BlenderClient {
    override async execute(code: string) {
      executedScripts.push(code);
      for (const line of code.split("\n")) {
        const save = line.match(/save_as_mainfile\(filepath=(".*")\)/);
        if (save) {
          const dest = JSON.parse(save[1]!);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, "blend");
        }
        const render = line.match(/render\.filepath = (".*")/);
        if (render) {
          const dest = JSON.parse(render[1]!);
          mkdirSync(dirname(dest), { recursive: true });
          createTinyPng(dest);
        }
      }
      return {
        blenderVersion: "5.0.0",
        objectCount: 4,
        camera: "Camera_Ref_1",
        nodeBounds: {
          terrain: { min: [-30, -30, 0], max: [30, 30, 4], objectCount: 1 },
          hero_statue: { min: [-1.5, 4.0, 0.5], max: [1.5, 6.0, 5.5], objectCount: 1 },
          main_building: { min: [-6.0, 12.0, 1.0], max: [6.0, 20.0, 13.0], objectCount: 1 },
        },
        objects: [
          {
            name: "Camera_Ref_1",
            type: "CAMERA",
            location: [0, -10, 4],
            dimensions: [0, 0, 0],
            matrixWorld: [
              [1, 0, 0, 0],
              [0, 1, 0, -10],
              [0, 0, 1, 4],
              [0, 0, 0, 1],
            ],
            materials: [],
          },
          { name: "Terrain_Proxy", type: "MESH", sceneNodeId: "terrain", location: [0, 0, 0], dimensions: [60, 60, 4], materials: [] },
          { name: "Hero_Proxy", type: "MESH", sceneNodeId: "hero_statue", location: [0, 5, 3], dimensions: [3, 2, 5], materials: [] },
          { name: "Building_Proxy", type: "MESH", sceneNodeId: "main_building", location: [0, 16, 7], dimensions: [12, 8, 12], materials: [] },
        ],
      };
    }
  }

  const prevRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
  const store = new SceneStore(root, new FakeBlender("127.0.0.1", 0));
  const created = store.create("还原参考图里的广场与雕像场景", { local_path: refPath });
  await store.settled();
  assert.equal(store.get(created.id).error, undefined, `create failed: ${store.get(created.id).error}`);
  const planned = store.plan(created.id, {
    summary: "广场雕像与建筑布局复刻",
    referenceMode: "reconstruction",
    referenceConsistency: "strict_euclidean",
    criteria: [
      { id: "c_layout", description: "粗体块空间布局、尺度与主相机透视正确", severity: "blocker" },
      { id: "c_geom", description: "雕像与建筑单体几何造型准确", severity: "blocker" },
      { id: "c_comp", description: "最终整场构图与景深对齐", severity: "blocker", scope: "global" },
    ],
    steps: ["粗体块布局与相机锚定", "单体高精几何制作", "最终构图对齐"],
    visualThreshold: 85,
    graph: [
      { id: "terrain", label: "广场地面", kind: "object", parentId: null, blenderObjectNames: ["Terrain_Proxy"], description: "广场坡面", sceneRole: "terrain" },
      { id: "hero_statue", label: "主雕像", kind: "object", parentId: null, blenderObjectNames: ["Hero_Proxy"], description: "前景雕像", sceneRole: "subject" },
      { id: "main_building", label: "主建筑", kind: "object", parentId: null, blenderObjectNames: ["Building_Proxy"], description: "中景建筑", sceneRole: "subject" },
    ],
    assets: [
      { nodeId: "terrain", kind: "structure", reason: "Continuous ground surface" },
      { nodeId: "hero_statue", kind: "object", reason: "Organic sculpted statue via 3D Provider" },
      { nodeId: "main_building", kind: "procedural_architecture", reason: "Multi-part architectural building" },
    ],
    referenceAnchors: [
      { id: "a_statue", description: "前景雕像", targetBox: [0.35, 0.45, 0.55, 0.85] },
      { id: "a_building", description: "中景建筑", targetBox: [0.2, 0.15, 0.8, 0.65] },
    ],
    referenceChecks: [
      { id: "rc_statue", reference: "reference", nodeId: "hero_statue", kind: "box", targetBox: [0.35, 0.45, 0.55, 0.85], tolerance: 0.08 },
      { id: "rc_building", reference: "reference", nodeId: "main_building", kind: "box", targetBox: [0.2, 0.15, 0.8, 0.65], tolerance: 0.08 },
    ],
    workflow: {
      stages: [
        { name: "layout", criterionIds: ["c_layout"], budget: 2 },
        { name: "geometry", criterionIds: ["c_geom"], budget: 4 },
        { name: "composition", criterionIds: ["c_comp"], budget: 3 },
        { name: "final", criterionIds: ["c_layout", "c_geom", "c_comp"], budget: 2 },
      ],
      compositionApproval: true,
    },
  });

  // Mark plan overlay inspected & pass plan review
  planned.planOverlayInspected = ["reference"];
  store.reviewGraph(created.id, {
    checks: [
      { id: "coverage", passed: true, evidence: "All subjects covered." },
      { id: "hierarchy", passed: true, evidence: "Hierarchy clean." },
      { id: "spatial", passed: true, evidence: "Spatial targets bound." },
      { id: "stage_checklists", passed: true, evidence: "Layout -> geometry -> composition stages mapped." },
    ],
    referenceEvidence: [{ reference: "reference", observation: "Primary view verified." }],
  });

  const beforeLayoutEdit = store.snapshot(store.get(created.id), "http://127.0.0.1:4412");
  assert.equal((beforeLayoutEdit.workflowState as { phase: string }).phase, "layout");
  assert.equal((beforeLayoutEdit.workflowState as { presentation: { mode: string } }).presentation.mode, "structural");

  // Layout edit succeeds WITHOUT resolving provider asset strategy for hero_statue
  store.edit(created.id, "# layout proxy blockout\npass");
  await store.settled();
  const afterLayoutEdit = store.get(created.id);
  assert.equal(afterLayoutEdit.stage, "review");
  assert.ok(afterLayoutEdit.layoutAnchors, "layout edit should persist layoutAnchors");
  assert.deepEqual(afterLayoutEdit.layoutAnchors!.nodes.hero_statue!.dimensions, [3, 2, 5]);
  assert.deepEqual(afterLayoutEdit.layoutAnchors!.nodes.main_building!.dimensions, [12, 8, 12]);
  assert.equal(afterLayoutEdit.layoutAnchors!.nodes.hero_statue!.minZ, 0.5);
  assert.ok(typeof afterLayoutEdit.layoutAnchors!.nodes.hero_statue!.distanceToPrimaryCamera === "number");
  assert.ok(typeof afterLayoutEdit.layoutAnchors!.nodes.hero_statue!.facingYawDeg === "number");

  // Layout script skipped procedural_architecture & provider purity guards
  const layoutScript = executedScripts.at(-1)!;
  assert.ok(layoutScript.includes("_provider_assets = _guard_json.loads(\"[]\")"), "layout should skip provider purity check");
  assert.ok(layoutScript.includes("_proc_arch_specs = _guard_json.loads(\"[]\")"), "layout should skip procedural_architecture poly guard");

  // Layout review passes with relaxed threshold (75 >= 85 - 12 = 73) and no local_crops/nodeChecklist required,
  // and auto-advances straight to geometry (without pausing at awaiting_review).
  const reviewed = store.review(created.id, {
    iteration: afterLayoutEdit.iteration,
    inspectionId: afterLayoutEdit.inspection!.id,
    criteria: [{ id: "c_layout", passed: true, evidence: "粗体块尺度、位置与主相机视野正确。" }],
    observations: [{
      criterionId: "c_layout",
      nodeId: "hero_statue",
      referenceView: "reference",
      target: "前景雕像与中景建筑空间布局",
      actual: "雕像在前景、建筑在中景，尺度比例协调",
      evidence: "灰盒主视角空间层次与参考图一致",
      sceneEvidence: "nodeBounds hero_statue 3x2x5m, main_building 12x8x12m",
    }],
    referenceEvidence: [{ reference: "reference", observation: "粗体块与主视角大体一致", matches: true }],
    visualScore: 76,
    regressions: [],
    repairable: false,
    nextAction: "进入几何阶段按 layoutAnchors 制作单体高精模型。",
  });

  const postLayoutState = store.workflowState(reviewed);
  assert.equal(postLayoutState.phase, "geometry", "passing layout must auto-advance directly to geometry");
  assert.equal(reviewed.stage, "edit", "layout should not pause for user confirmation");
  assert.ok(reviewed.layoutAnchors?.nodes.hero_statue, "layoutAnchors must persist into geometry");

  // Now in geometry, editing WITHOUT resolving hero_statue provider strategy MUST throw!
  assert.throws(
    () => store.edit(created.id, "# attempt geometry without provider asset\npass"),
    /Resolve provider discovery and asset strategy for hero_statue/,
  );

  // Record fallback strategy so geometry edit runs and verify layoutAnchors is injected into scene_utils context
  store.recordAsset(created.id, {
    nodeId: "hero_statue",
    providers: [],
    evidence: "No external 3D provider in test",
    discovery: { tools: "scene_edit only", skills: "blender-scene only" },
  });
  store.edit(created.id, "# geometry refine\npass");
  await store.settled();
  const geomScript = executedScripts.at(-1)!;
  assert.ok(geomScript.includes("layoutAnchors"), "geometry edit must inject layoutAnchors into scene_utils reference context");
  assert.ok(geomScript.includes("hero_statue"), "injected layoutAnchors must include hero_statue dimensions");
  } finally {
    if (prevRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = prevRoots;
  }
});
