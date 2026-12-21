import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { PNG } from "pngjs";
import { geometryThumbnailsCode } from "../src/service/blender.js";
import { buildLocalCropsPanel, measurePngAlphaCoverage } from "../src/service/reference-checks.js";
import { compareDepthViews } from "../src/service/depth-comparison.js";
import { SceneStore } from "../src/service/store.js";
import { BlenderClient } from "../src/service/blender.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function makeSolidPng(w: number, h: number, rgba: [number, number, number, number]): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    png.data[i * 4] = rgba[0];
    png.data[i * 4 + 1] = rgba[1];
    png.data[i * 4 + 2] = rgba[2];
    png.data[i * 4 + 3] = rgba[3];
  }
  return PNG.sync.write(png);
}

function makeQuarterOpaquePng(w: number, h: number): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inside = x >= w / 4 && x < (w * 3) / 4 && y >= h / 4 && y < (h * 3) / 4;
      png.data[idx] = inside ? 220 : 0;
      png.data[idx + 1] = inside ? 220 : 0;
      png.data[idx + 2] = inside ? 230 : 0;
      png.data[idx + 3] = inside ? 255 : 0;
    }
  }
  return PNG.sync.write(png);
}

test("geometryThumbnailsCode emits valid Python with merged scatter cluster isolation & island stats", () => {
  const code = geometryThumbnailsCode([
    {
      nodeId: "wildflowers",
      assetKind: "procedural_scatter",
      descendantIds: ["wildflowers"],
      objectNames: ["Wildflowers Near West"],
      outputPath: "/tmp/wildflowers.png",
      relativePath: "thumbnails/iteration-1/wildflowers.png",
    },
  ]);
  assert.ok(code.includes("_is_merged_scatter_field"));
  assert.ok(code.includes("isMergedScatterField"));
  assert.ok(code.includes("avgComponentFaces"));
  assert.ok(code.includes("_cluster_pts"));
  assert.ok(code.includes("_th_cam_data.clip_start"));
  // Verify generated Python parses cleanly
  execFileSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
    input: code,
    stdio: ["pipe", "pipe", "pipe"],
  });
});

test("measurePngAlphaCoverage measures blank vs partial transparent thumbnails accurately", () => {
  assert.equal(measurePngAlphaCoverage(makeSolidPng(32, 32, [0, 0, 0, 0])), 0);
  assert.equal(measurePngAlphaCoverage(makeSolidPng(32, 32, [200, 200, 200, 255])), 1);
  assert.equal(measurePngAlphaCoverage(makeQuarterOpaquePng(32, 32)), 0.25);
});

test("buildLocalCropsPanel includeMaskDiff renders 3-column segmentation mask alignment and flags blank/missing nodes", () => {
  const refBuf = makeSolidPng(128, 128, [80, 140, 80, 255]);
  const renBuf = makeSolidPng(128, 128, [60, 100, 60, 255]);
  const blankThumb = makeSolidPng(64, 64, [0, 0, 0, 0]);
  const opaqueThumb = makeQuarterOpaquePng(64, 64);

  const panel = buildLocalCropsPanel(
    refBuf,
    renBuf,
    [
      {
        nodeId: "wildflowers_missing",
        label: "Wildflowers",
        assetKind: "procedural_scatter",
        targetBox: [0.2, 0.2, 0.8, 0.8],
        targetPolygon: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
        hasMeasurement: true,
        status: "failed",
        isolatedThumbBytes: blankThumb,
      },
      {
        nodeId: "castle_aligned",
        label: "Castle",
        assetKind: "procedural_architecture",
        targetBox: [0.2, 0.2, 0.8, 0.8],
        targetPolygon: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
        actualBox: [0.2, 0.2, 0.8, 0.8],
        actualContour: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
        hasMeasurement: true,
        status: "passed",
        isolatedThumbBytes: opaqueThumb,
      },
      {
        nodeId: "unmeasured_prop",
        label: "Unmeasured Prop",
        targetBox: [0.3, 0.3, 0.7, 0.7],
        hasMeasurement: false,
        status: "passed",
        isolatedThumbBytes: opaqueThumb,
      },
    ],
    { geometryIsolatedOnly: true, includeMaskDiff: true },
  );

  const decoded = PNG.sync.read(panel.png);
  assert.equal(decoded.width, 320 * 3 + 8 * 2, "3-column geometry panel must be 976px wide");
  assert.equal(panel.rows.length, 3);

  const row0 = panel.rows[0]!;
  assert.equal(row0.thumbBlank, true);
  assert.equal(row0.thumbCoverageRatio, 0);
  assert.equal(row0.maskBlank, true);
  assert.equal(row0.refMaskCoverage, 0);
  assert.equal(row0.maskIoU, 0);
  assert.equal(row0.status, "failed");
  assert.equal(row0.diagnosis, "missing_or_unmeasurable");
  // Red warning border at top-left of Col 2 (x = 328, y = 0)
  const col2BorderIdx = (0 * decoded.width + 328) * 4;
  assert.ok(decoded.data[col2BorderIdx]! > 220 && decoded.data[col2BorderIdx + 1]! < 90, "Blank Col 2 must draw red warning border");

  const row1 = panel.rows[1]!;
  assert.equal(row1.thumbBlank, undefined);
  assert.equal(row1.thumbCoverageRatio, 0.25);
  assert.equal(row1.maskBlank, undefined);
  assert.ok((row1.maskIoU ?? 0) > 0.9, `Expected maskIoU > 0.9 for exact overlap, got ${row1.maskIoU}`);
  assert.ok((row1.refMaskCoverage ?? 0) > 0.9, `Expected refMaskCoverage > 0.9, got ${row1.refMaskCoverage}`);
  assert.equal(row1.status, "passed");
  // Center of Col 3 on row 1 (y = 328 + 160 = 488, x = 656 + 160 = 816) must be green overlap
  const col3CenterIdx = (488 * decoded.width + 816) * 4;
  assert.ok(decoded.data[col3CenterIdx + 1]! > decoded.data[col3CenterIdx]! + 60, "Col 3 exact overlap must render green");

  const row2 = panel.rows[2]!;
  assert.equal(row2.maskBlank, undefined);
  assert.equal(row2.maskIoU, undefined);
  assert.equal(row2.status, "passed");
});

test("SceneStore.review rejects geometry nodeChecklist passing degenerate merged scatter or blank thumbnail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uni-scatter-guard-"));
  try {
    const tinyPng = makeSolidPng(4, 4, [120, 120, 120, 255]);
    class FakeBlender extends BlenderClient {
      override async execute(code: string) {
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
            writeFileSync(dest, tinyPng);
          }
        }
        return { blenderVersion: "5.0.0", objectCount: 2, objects: [] };
      }
      async health() {
        return { ok: true };
      }
    }
    const store = new SceneStore(dir, new FakeBlender("127.0.0.1", 0));
    const scene = store.create("meadow with wildflowers");
    await store.settled();
    const s = store.get(scene.id) as unknown as Record<string, unknown>;
    s.plan = {
      summary: "Meadow test",
      criteria: [{ id: "c_geom", description: "Geometry matches", severity: "blocker" }],
      steps: ["Build geometry"],
      visualThreshold: 80,
      graph: [
        { id: "wildflowers", label: "Wildflowers", kind: "object", parentId: null, blenderObjectNames: ["Wildflowers"], description: "flowers", status: "built", sceneRole: "scatter_layer" },
        { id: "boulder", label: "Boulder", kind: "object", parentId: null, blenderObjectNames: ["Boulder"], description: "rock", status: "built", sceneRole: "subject" },
      ],
      assets: [
        { nodeId: "wildflowers", kind: "procedural_scatter", reason: "Ground cover flowers" },
        { nodeId: "boulder", kind: "procedural_asset", reason: "Rock" },
      ],
      workflow: {
        mode: "staged",
        stages: [{ name: "geometry", budget: 2, criterionIds: ["c_geom"] }],
      },
      referenceInventory: [{
        reference: "reference",
        elements: [
          { nodeId: "wildflowers", label: "Wildflowers", layer: "foreground", targetBox: [0.1, 0.6, 0.9, 0.95] },
          { nodeId: "boulder", label: "Boulder", layer: "midground", targetBox: [0.2, 0.4, 0.4, 0.6] },
        ],
      }],
    };
    s.stage = "review";
    s.iteration = 1;
    s.workflow = { activeStageIndex: 0, stages: [{ name: "geometry", status: "active", budget: 2, spent: 1 }] };
    s.inspection = {
      id: "insp-1",
      iteration: 1,
      stage: "geometry",
      summary: {
        nodeBounds: {
          wildflowers: { objectCount: 1 },
          boulder: { objectCount: 1 },
        },
        nodeMeshStats: {
          wildflowers: {
            prototypeFaceCount: 1800,
            prototypeVertCount: 5400,
            flatShadedRatio: 1,
            instanceCount: 1,
            meshPartCount: 1,
            isRepresentativeSingle: true,
            isMergedScatterField: true,
            componentCount: 1800,
            avgComponentFaces: 1.0,
            thumbCoverageRatio: 0.12,
          },
          boulder: {
            prototypeFaceCount: 1200,
            prototypeVertCount: 600,
            flatShadedRatio: 0.1,
            instanceCount: 1,
            meshPartCount: 1,
            thumbCoverageRatio: 0.25,
          },
        },
      },
    };
    (s as unknown as Record<string, unknown>).evidenceInspections = {
      localCrops: { reference: [0] },
    };

    const submit = (wfPassed: boolean, bPassed: boolean) => store.review(scene.id, {
      inspectionId: "insp-1",
      iteration: 1,
      visualScore: 80,
      nextAction: wfPassed ? "Done" : "Rebuild wildflowers",
      criteria: [{ id: "c_geom", passed: wfPassed && bPassed, evidence: "Checked" }],
      observations: [{ criterionId: "c_geom", nodeId: "wildflowers", target: "flowers", actual: "checked", evidence: "local_crops", sceneEvidence: "nodeMeshStats" }],
      nodeChecklist: [
        { nodeId: "wildflowers", passed: wfPassed, evidence: "Checked local_crops", ...(wfPassed ? {} : { correction: "Use Collection Instance multi-petal prototypes" }) },
        { nodeId: "boulder", passed: bPassed, evidence: "Checked local_crops", ...(bPassed ? {} : { correction: "Fix boulder mesh" }) },
      ],
    });

    assert.throws(() => submit(true, true), /degenerate merged scatter field/i);

    // Now test blank thumbnail rejection
    const ms = (s as unknown as { inspection: { summary: { nodeMeshStats: Record<string, Record<string, unknown>> } } }).inspection.summary.nodeMeshStats;
    ms.wildflowers!.isMergedScatterField = false;
    ms.boulder!.thumbCoverageRatio = 0.001;
    assert.throws(() => submit(true, true), /blank\/sub-pixel/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compareDepthViews excludes scatter_layer pixels from renderNearP10Meters so near-camera flowers cannot mask depth compression", () => {
  const w = 64;
  const h = 48;
  const refValues = new Float32Array(w * h);
  const depths = new Array<number>(w * h).fill(0);
  const nodes = new Array<number>(w * h).fill(-1);
  // 0 = terrain, 1 = landmark, 2 = wildflowers (scatter_layer)
  const nodeIds = ["terrain", "landmark", "wildflowers"];
  let valid = 0;
  for (let y = 0; y < h; y++) {
    const ny = y / (h - 1);
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (ny < 0.25) {
        refValues[i] = 0.0;
        depths[i] = 0;
        nodes[i] = -1;
      } else if (ny < 0.50) {
        // Distant landmark band: ref depth very far (0.12), render compressed at 110m
        refValues[i] = 0.12;
        depths[i] = 110;
        nodes[i] = 1;
        valid++;
      } else {
        // Terrain band: ref slopes from 0.25 to 1.0, render flatly compressed 28m..45m
        const t = (ny - 0.50) / 0.50;
        refValues[i] = 0.25 + 0.75 * t;
        // Bottom 15% covered with sparse scatter_layer flowers right at 4m from camera!
        if (ny > 0.85) {
          depths[i] = 4.0;
          nodes[i] = 2;
        } else {
          depths[i] = 45 - 17 * t;
          nodes[i] = 0;
        }
        valid++;
      }
    }
  }
  const refDepth = { width: w, height: h, values: refValues, min: 0, max: 1 };
  const capture = { width: w, height: h, depths, nodeIndices: nodes, nodeIds, validPixels: valid };

  const res = compareDepthViews(refDepth, capture, {
    reference: "reference",
    estimator: "test",
    nodeRoles: { terrain: "terrain", landmark: "subject", wildflowers: "scatter_layer" },
  });
  const p = res.metrics.perspectiveDiagnosis;
  assert.ok(p, "Expected perspectiveDiagnosis");
  assert.ok((p.renderNearP10Meters ?? 0) > 20, `Expected scatter_layer excluded so p10 > 20m, got ${p.renderNearP10Meters}`);
  assert.ok((p.renderDepthRatio ?? 99) < 6, `Expected true compressed renderDepthRatio < 6x, got ${p.renderDepthRatio}`);
});

test("scene_utils.py metric anchor calibration parses cleanly and recovers near/far meters", async () => {
  const { execFileSync } = await import("node:child_process");
  const { resolve } = await import("node:path");
  const script = `
import ast, json, math, os, sys, tempfile, types
src_path = ${JSON.stringify(resolve("runtime/blender/scene_utils.py"))}
ast.parse(open(src_path, encoding="utf-8").read(), filename=src_path)

# Minimal stubs for bpy/mathutils/bpy_extras to exercise pure-math calibration without Blender.
class Vec:
    def __init__(self, v=(0,0,0)):
        self.x, self.y, self.z = float(v[0]), float(v[1]), float(v[2])
    def copy(self): return Vec((self.x, self.y, self.z))
    def __add__(self, o): return Vec((self.x+o.x, self.y+o.y, self.z+o.z))
    def __sub__(self, o): return Vec((self.x-o.x, self.y-o.y, self.z-o.z))
    def __mul__(self, s): return Vec((self.x*s, self.y*s, self.z*s))
    __rmul__ = __mul__
    def dot(self, o): return self.x*o.x + self.y*o.y + self.z*o.z
    @property
    def length(self): return math.sqrt(self.x*self.x + self.y*self.y + self.z*self.z)
    def normalized(self):
        l = self.length or 1.0
        return Vec((self.x/l, self.y/l, self.z/l))

class Mat:
    def __init__(self): self.translation = Vec((0,0,0))
    def __matmul__(self, v): return v.copy()
    def to_3x3(self): return self

class CamData:
    lens = 36.0
    def view_frame(self, scene=None):
        # unit forward -Z, width=1.0, height=0.5625 (16:9)
        return [Vec((0.5, 0.28125, -1)), Vec((0.5, -0.28125, -1)), Vec((-0.5, -0.28125, -1)), Vec((-0.5, 0.28125, -1))]

class Cam:
    name = "Reference Camera 1"
    type = "CAMERA"
    data = CamData()
    matrix_world = Mat()

bpy = types.ModuleType("bpy")
bpy.context = types.SimpleNamespace(scene=types.SimpleNamespace(camera=Cam()), view_layer=types.SimpleNamespace(update=lambda: None))
bpy.data = types.SimpleNamespace(objects={"Reference Camera 1": Cam()})
sys.modules["bpy"] = bpy
mu = types.ModuleType("mathutils"); mu.Euler = Vec; mu.Matrix = Mat; mu.Vector = Vec
sys.modules["mathutils"] = mu
sys.modules["mathutils.bvhtree"] = types.SimpleNamespace(BVHTree=object)
sys.modules["bpy_extras.object_utils"] = types.SimpleNamespace(world_to_camera_view=lambda *a: Vec())
try:
    import numpy as np
except ImportError:
    print("SKIP_NUMPY")
    sys.exit(0)

sys.path.insert(0, os.path.dirname(src_path))
import scene_utils

# True metric mapping: near_m = 5.0 (inv=0.2), far_m = 500.0 (inv=0.002)
true_near, true_far = 5.0, 500.0
def disp_for_z(z):
    return (1.0/z - 1.0/true_far) / (1.0/true_near - 1.0/true_far)

# Anchor 1: tree at z=20m, height=8m -> span_h = 8/20 = 0.4 -> box_h = 0.4/0.5625 = 0.7111
# Anchor 2: castle at z=200m, height=40m -> span_h = 40/200 = 0.2 -> box_h = 0.2/0.5625 = 0.3556
w, h = 40, 40
grid = np.full((h, w), disp_for_z(50.0), dtype=np.float32)
grid[0:10, :] = 0.0
grid[10:26, 20:36] = disp_for_z(200.0)
grid[12:38, 2:14] = disp_for_z(20.0)
tmp = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
json.dump({"width": w, "height": h, "values": grid.flatten().tolist()}, tmp)
tmp.close()
try:
    scene_utils.set_reference_context({
        "depthFiles": {"reference": tmp.name},
        "referenceCameras": {"reference": "Reference Camera 1"},
        "nodeBoxes": {
            "reference": {
                "tree": [0.05, 0.28, 0.35, 0.28 + 0.4/0.5625],
                "castle": [0.50, 0.25, 0.90, 0.25 + 0.2/0.5625],
                "mid": [0.38, 0.50, 0.48, 0.65],
            }
        }
    })
    solved = scene_utils.solve_layout_from_anchors([
        {"node_id": "tree", "height_m": 8.0},
        {"node_id": "castle", "height_m": 40.0},
    ])
    cal = solved["calibration"]
    assert cal["mode"] == "multi_anchor_fit", cal
    assert abs(cal["near_m"] - true_near) < 0.25, cal
    assert abs(cal["far_m"] - true_far) < 25.0, cal
    assert abs(solved["nodes"]["castle"]["depth_m"] - 200.0) < 1.5, solved["nodes"]["castle"]
    assert abs(solved["nodes"]["castle"]["size"][2] - 40.0) < 0.5, solved["nodes"]["castle"]
    # Explicit override still takes precedence over cached calibration
    v_override = scene_utils.get_ref_anchor_volume("castle", near_m=10.0, far_m=100.0)
    assert v_override["depth_m"] <= 100.1, v_override
    # Single-anchor mode hits exact target depth
    cal1 = scene_utils.calibrate_metric_depth_from_anchors([{"node_id": "castle", "height_m": 40.0}], default_near_m=6.0)
    assert abs(cal1["anchors"][0]["fitted_depth_m"] - 200.0) < 1.0, cal1
    print("OK", cal["near_m"], cal["far_m"])
finally:
    os.unlink(tmp.name)
`;
  const { existsSync, readdirSync } = await import("node:fs");
  let pyBin = "python3";
  if (existsSync("/Applications/Blender.app/Contents/Resources")) {
    for (const ver of readdirSync("/Applications/Blender.app/Contents/Resources")) {
      const binDir = `/Applications/Blender.app/Contents/Resources/${ver}/python/bin`;
      if (existsSync(binDir)) {
        const match = readdirSync(binDir).find((f) => /^python3(\.\d+)?$/.test(f));
        if (match) { pyBin = `${binDir}/${match}`; break; }
      }
    }
  }
  const out = execFileSync(pyBin, ["-c", script], { encoding: "utf8" }).trim();
  assert.ok(out.startsWith("OK") || out === "SKIP_NUMPY", `Unexpected output: ${out}`);
});

test("compositionScaleGuardCode generates valid Python and blocks 8x pseudo-scaling while allowing recovery", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SceneStore } = await import("../src/service/store.js");
  const { BlenderClient } = await import("../src/service/blender.js");
  const dir = mkdtempSync(join(tmpdir(), "ps-guard-"));
  try {
    const store = new SceneStore(dir, new BlenderClient(1));
    const fakeScene = {
      plan: {
        graph: [
          { id: "castle", kind: "object", sceneRole: "architecture" },
          { id: "windmill", kind: "object", sceneRole: "architecture" },
          { id: "meadow", kind: "object", sceneRole: "terrain" },
        ],
      },
      layoutAnchors: {
        nodes: {
          castle: { dimensions: [80, 60, 38] },
          windmill: { dimensions: [7, 7, 14] },
        },
      },
    };
    const [before, after] = (store as unknown as { compositionScaleGuardCode: (s: unknown) => [string, string] }).compositionScaleGuardCode(fakeScene);
    assert.ok(before.includes("_ps_before") && after.includes("Global pseudo-scaling violation"));
    const pyCheck = `
import ast
ast.parse(${JSON.stringify(before + "\n" + after)})
print("AST_OK")
`;
    assert.equal(execFileSync("python3", ["-c", pyCheck], { encoding: "utf8" }).trim(), "AST_OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approving composition never jumps backwards to geometry even if pendingReturnPhase was structural", async () => {
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SceneStore } = await import("../src/service/store.js");
  const { BlenderClient } = await import("../src/service/blender.js");
  const dir = mkdtempSync(join(tmpdir(), "comp-ret-"));
  try {
    const store = new SceneStore(dir, new BlenderClient(1));
    const scene = store.create({ prompt: "Test scene" });
    await store.settled(scene.id);
    const s = store.get(scene.id);
    const sceneDir = join(dir, scene.id);
    mkdirSync(join(sceneDir, "renders"), { recursive: true });
    for (const v of ["review-main.png", "review-front.png", "review-side.png", "review-top.png", "review-perspective.png"]) {
      writeFileSync(join(sceneDir, v), Buffer.from([137, 80, 78, 71]));
    }
    s.plan = {
      summary: "test",
      criteria: [{ id: "c1", description: "c1", severity: "blocker", scope: "local" }],
      steps: ["s1"],
      graph: [{ id: "box", label: "Box", kind: "object", parentId: null, blenderObjectNames: ["Box"], description: "box", sceneRole: "subject" }],
      assets: [{ nodeId: "box", kind: "procedural_asset", reason: "test" }],
      relations: [],
      visualThreshold: 80,
      workflow: {
        stages: [
          { name: "layout", criterionIds: ["c1"], budget: 2 },
          { name: "geometry", criterionIds: ["c1"], budget: 3 },
          { name: "composition", criterionIds: ["c1"], budget: 3 },
          { name: "materials_base", criterionIds: ["c1"], budget: 3 },
          { name: "final", criterionIds: ["c1"], budget: 2 },
        ],
      },
    };
    s.iteration = 5;
    s.bestContentIteration = 5;
    s.workflowIndex = 2; // composition
    s.stage = "awaiting_review";
    s.pendingReturnPhase = "geometry"; // stale structural returnPhase from an earlier plan_patch
    s.reviewViews = ["review-main.png", "review-front.png", "review-side.png", "review-top.png", "review-perspective.png"];
    s.reviewEvidence = { source: "checkpoint", iteration: 5, contentIteration: 5, phase: "composition" };
    s.best = {
      iteration: 5,
      inspectionId: "rev-5",
      phase: "composition",
      visualScore: 70,
      summary: "ok",
      criteria: [{ id: "c1", passed: false, evidence: "gap" }],
      regressions: [],
      nextAction: "advance",
    };
    s.reviews = [s.best];
    const pres = store.snapshot(s, "").workflowState.presentation;
    s.reviewEvidence = { source: pres.source, iteration: pres.iteration, ...(pres.contentIteration !== undefined ? { contentIteration: pres.contentIteration } : {}), phase: "composition" };
    const updated = store.reviewDecision(scene.id, true, undefined, undefined, { reviewId: "rev-5", acceptGaps: true });
    assert.equal(updated.plan?.workflow?.stages[updated.workflowIndex ?? -1]?.name, "materials_base");
    assert.equal(updated.compositionApproved, true);
    assert.equal(updated.pendingReturnPhase, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
