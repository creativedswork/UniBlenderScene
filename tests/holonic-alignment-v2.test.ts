import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import {
  freezeReferenceChecks,
  measureReferenceChecks,
  referenceOverlay,
  type ReferenceCheck,
  type ReferenceCapture,
} from "../src/service/reference-checks.js";
import { SceneStore, type SceneNode } from "../src/service/store.js";
import { validateHolonSpecs, type HolonSpec } from "../src/service/workflow-guards.js";
import { substrateGuardCode } from "../src/service/blender.js";
import type { BlenderExecutor } from "../src/service/blender-pool.js";
import * as managedLocal from "../scripts/managed-local.js";

const sampleGraph: SceneNode[] = [
  { id: "street_group", label: "Street", kind: "group", parentId: null, blenderObjectNames: [], description: "Group" },
  { id: "food_stall", label: "Food Stall", kind: "object", parentId: "street_group", blenderObjectNames: ["Food_Stall"], description: "Stall" },
  { id: "android_walker", label: "Android", kind: "object", parentId: "street_group", blenderObjectNames: ["Android_1"], description: "Android" },
];

test("Task 1: freezeReferenceChecks validates kind=box across primary and auxiliary references", () => {
  const validChecks = [
    {
      id: "cam4_stall_box",
      kind: "box",
      reference: "reference-4",
      nodeId: "food_stall",
      targetBox: [0.02, 0.25, 0.38, 0.92],
      tolerance: 0.05,
    },
    {
      id: "cam4_android_box",
      kind: "box",
      reference: "reference-4",
      nodeId: "android_walker",
      objectName: "Android_1",
      targetBox: [0.76, 0.34, 0.94, 0.96],
      tolerance: 0.06,
    },
  ] as unknown as ReferenceCheck[];

  const frozen = freezeReferenceChecks([], validChecks, ["reference", "reference-4"], sampleGraph);
  assert.equal(frozen.length, 2);
  assert.equal(frozen[0]!.kind, "box");

  // Reject inverted or out-of-range targetBox
  assert.throws(() => freezeReferenceChecks([], [
    {
      id: "bad_box_inverted",
      kind: "box",
      reference: "reference-4",
      nodeId: "food_stall",
      targetBox: [0.5, 0.2, 0.3, 0.8],
      tolerance: 0.05,
    } as unknown as ReferenceCheck,
  ], ["reference", "reference-4"], sampleGraph), /box/i);

  assert.throws(() => freezeReferenceChecks([], [
    {
      id: "bad_box_oob",
      kind: "box",
      reference: "reference-4",
      nodeId: "food_stall",
      targetBox: [-0.1, 0.2, 0.4, 0.8],
      tolerance: 0.05,
    } as unknown as ReferenceCheck,
  ], ["reference", "reference-4"], sampleGraph), /box/i);
});

test("Task 1: measureReferenceChecks evaluates kind=box max edge error and unmeasurable state", () => {
  const checks = [
    {
      id: "stall_box",
      kind: "box",
      reference: "reference-4",
      nodeId: "food_stall",
      targetBox: [0.10, 0.20, 0.40, 0.80],
      tolerance: 0.05,
    },
    {
      id: "android_box",
      kind: "box",
      reference: "reference-4",
      nodeId: "android_walker",
      targetBox: [0.75, 0.30, 0.92, 0.95],
      tolerance: 0.05,
    },
    {
      id: "missing_box",
      kind: "box",
      reference: "reference-4",
      nodeId: "food_stall",
      objectName: "Missing_Obj",
      targetBox: [0.50, 0.40, 0.65, 0.70],
      tolerance: 0.05,
    },
  ] as unknown as ReferenceCheck[];

  const captures = [
    {
      id: "stall_box",
      camera: "Reference Camera 4",
      actualBox: [0.12, 0.19, 0.43, 0.81],
      objectNames: ["Food_Stall"],
      samples: [],
    },
    {
      id: "android_box",
      camera: "Reference Camera 4",
      actualBox: [0.62, 0.30, 0.82, 0.95], // left edge shifted by 0.13 > 0.05!
      objectNames: ["Android_1"],
      samples: [],
    },
    {
      id: "missing_box",
      camera: "Reference Camera 4",
      samples: [],
      reason: "No visible pixels for the mapped node/object in this camera view.",
    },
  ] as unknown as ReferenceCapture[];

  const measured = measureReferenceChecks(checks, captures) as unknown as {
    id: string;
    status: string;
    maxError?: number;
    actualBox?: number[];
    targetBox?: number[];
  }[];

  assert.equal(measured[0]!.status, "passed");
  assert.ok(Math.abs(measured[0]!.maxError! - 0.03) < 1e-6);
  assert.deepEqual(measured[0]!.actualBox, [0.12, 0.19, 0.43, 0.81]);
  assert.deepEqual(measured[0]!.targetBox, [0.10, 0.20, 0.40, 0.80]);

  assert.equal(measured[1]!.status, "failed");
  assert.ok(Math.abs(measured[1]!.maxError! - 0.13) < 1e-6);

  assert.equal(measured[2]!.status, "unmeasurable");
});

test("Task 1: referenceOverlay blends reference image at 45% and draws target + actual boxes", () => {
  const width = 40, height = 30;
  const renderPng = new PNG({ width, height });
  const refPng = new PNG({ width, height });
  for (let i = 0; i < width * height * 4; i += 4) {
    // Render is dark gray (40), Reference is bright (200)
    renderPng.data[i] = 40; renderPng.data[i + 1] = 40; renderPng.data[i + 2] = 40; renderPng.data[i + 3] = 255;
    refPng.data[i] = 200; refPng.data[i + 1] = 100; refPng.data[i + 2] = 50; refPng.data[i + 3] = 255;
  }

  const checks = [
    {
      id: "box_fail",
      kind: "box",
      reference: "reference-4",
      nodeId: "food_stall",
      targetBox: [0.1, 0.2, 0.4, 0.8],
      tolerance: 0.05,
    },
  ] as unknown as ReferenceCheck[];
  const captures = [
    {
      id: "box_fail",
      camera: "Reference Camera 4",
      actualBox: [0.5, 0.2, 0.8, 0.8],
      objectNames: ["Food_Stall"],
      samples: [],
    },
  ] as unknown as ReferenceCapture[];
  const measurements = measureReferenceChecks(checks, captures);
  const outBytes = (referenceOverlay as unknown as (r: Buffer, m: unknown, ref?: Buffer) => Buffer)(
    PNG.sync.write(renderPng),
    measurements,
    PNG.sync.write(refPng),
  );
  const outPng = PNG.sync.read(outBytes);
  assert.deepEqual([outPng.width, outPng.height], [width, height]);
  // Check top-left background pixel (0, 0) blended: round(0.45 * 200 + 0.55 * 40) = 90 + 22 = 112
  assert.equal(outPng.data[0], 112);
  // Check cyan targetBox left border at x = round(0.1 * 39) = 4, y = 12 -> cyan [42, 225, 255]
  const targetIdx = (12 * width + 4) * 4;
  assert.deepEqual([outPng.data[targetIdx], outPng.data[targetIdx + 1], outPng.data[targetIdx + 2]], [42, 225, 255]);
  // Check red failed actualBox left border at x = round(0.5 * 39) = 20, y = 12 -> red [255, 68, 68]
  const actualIdx = (12 * width + 20) * 4;
  assert.deepEqual([outPng.data[actualIdx], outPng.data[actualIdx + 1], outPng.data[actualIdx + 2]], [255, 68, 68]);
});

test("Task 2: validateHolonSpecs validates pairedReference and croppedReferences slot budget", () => {
  const graph = [
    { id: "diner_zone", kind: "group" as const },
    { id: "road", kind: "object" as const },
  ];
  const valid = validateHolonSpecs([
    {
      holonId: "cam4_diner_zone",
      nodeId: "diner_zone",
      summary: "Sidewalk diner and cyborg clinic close-up zone",
      worldBounds: { min: [-16, 26, -0.5], max: [-5, 45, 16] },
      localOrigin: [-9, 34, 0],
      pairedReference: "reference-4",
      croppedReferences: [
        { sourceReference: "reference-4", cropBox: [0.0, 0.2, 0.45, 0.9], label: "Diner stall detail" },
      ],
    } as unknown as HolonSpec,
  ], graph, ["reference", "reference-2", "reference-3", "reference-4"]);

  assert.equal((valid[0] as unknown as { pairedReference?: string }).pairedReference, "reference-4");

  // Reject unavailable pairedReference
  assert.throws(() => validateHolonSpecs([
    {
      holonId: "bad_ref",
      nodeId: "diner_zone",
      summary: "Missing ref",
      worldBounds: { min: [0, 0, 0], max: [10, 10, 10] },
      localOrigin: [5, 5, 0],
      pairedReference: "reference-5",
    } as unknown as HolonSpec,
  ], graph, ["reference", "reference-2"]), /pairedReference/i);

  // Reject > 5 croppedReferences when pairedReference occupies primary slot 0
  assert.throws(() => validateHolonSpecs([
    {
      holonId: "too_many_crops",
      nodeId: "diner_zone",
      summary: "Overflow",
      worldBounds: { min: [0, 0, 0], max: [10, 10, 10] },
      localOrigin: [5, 5, 0],
      pairedReference: "reference-2",
      croppedReferences: Array.from({ length: 6 }, (_, i) => ({
        sourceReference: "reference-2" as const,
        cropBox: [0.0, 0.0, 0.5, 0.5] as [number, number, number, number],
        label: `Crop ${i}`,
      })),
    } as unknown as HolonSpec,
  ], graph, ["reference", "reference-2"]), /cropped/i);
});

test("Task 2: extractSubstrate with pairedReference inherits primary reference, passes pairedCamera, and locks Holon_Main_Camera", async () => {
  const root = mkdtempSync(join(tmpdir(), "holon-camzone-"));
  const oldRefRoots = process.env.LOCAL_REFERENCE_ROOTS;
  process.env.LOCAL_REFERENCE_ROOTS = root;
  try {
    const png1 = new PNG({ width: 32, height: 18 });
    const png4 = new PNG({ width: 48, height: 27 });
    png4.data[0] = 222;
    const p1 = join(root, "ref1.png"), p2 = join(root, "ref2.png"), p3 = join(root, "ref3.png"), p4 = join(root, "ref4.png");
    writeFileSync(p1, PNG.sync.write(png1));
    writeFileSync(p2, PNG.sync.write(png1));
    writeFileSync(p3, PNG.sync.write(png1));
    writeFileSync(p4, PNG.sync.write(png4));

    const executedCodes: string[] = [];
    const fakeBlender: BlenderExecutor = {
      async execute(code: string) {
        executedCodes.push(code);
        for (const match of code.matchAll(/save_as_mainfile\(filepath=("([^"]+)"|'([^']+)')\)/g)) {
          const out = match[2] ?? match[3];
          if (out) writeFileSync(out, "BLEND_DATA");
        }
        return {
          objectCount: 3,
          objects: [{ name: "Substrate_Reference_Patch", type: "MESH" }],
          camera: "Holon_Main_Camera",
        };
      },
    };

    const store = new SceneStore(root, fakeBlender);
    const parent = store.create("制作如图所示场景", undefined, [
      { local_path: p1, attachmentNumber: 1, label: "Primary street" },
      { local_path: p2, attachmentNumber: 2, label: "Aerial" },
      { local_path: p3, attachmentNumber: 3, label: "Mid street" },
      { local_path: p4, attachmentNumber: 4, label: "Diner sidewalk" },
    ]);
    await store.settled();

    store.plan(parent.id, {
      summary: "Open-world street with camera-zone holon",
      criteria: [{ id: "c1", description: "Aligned street", severity: "blocker" }],
      steps: ["Build substrate, extract diner holon, assemble"],
      visualThreshold: 85,
      graph: [
        { id: "road", label: "Road", kind: "object", parentId: null, blenderObjectNames: ["Road"], description: "Road" },
        { id: "diner_zone", label: "Diner Zone", kind: "group", parentId: null, blenderObjectNames: [], description: "Diner" },
      ],
      assets: [
        { nodeId: "road", kind: "structure", reason: "Continuous road" },
        { nodeId: "diner_zone", kind: "holon", reason: "Camera 4 close-up zone" },
      ],
      holons: [
        {
          holonId: "diner_holon",
          nodeId: "diner_zone",
          summary: "Camera 4 diner sidewalk",
          worldBounds: { min: [-16, 26, -0.5], max: [-5, 45, 16] },
          localOrigin: [-9, 34, 0],
          pairedReference: "reference-4",
          croppedReferences: [
            { sourceReference: "reference-4", cropBox: [0.0, 0.25, 0.5, 0.9], label: "Counter close-up" },
          ],
        } as unknown as HolonSpec,
      ],
      referenceAnchors: [
        { id: "a1", description: "Left", targetBox: [0.1, 0.2, 0.4, 0.8] },
        { id: "a2", description: "Right", targetBox: [0.6, 0.2, 0.9, 0.8] },
      ],
      workflow: {
        stages: [
          { name: "geometry", criterionIds: ["c1"], budget: 3 },
          { name: "composition", criterionIds: ["c1"], budget: 2 },
          { name: "final", criterionIds: ["c1"], budget: 2 },
        ],
      },
    });
    store.reviewGraph(parent.id, {
      checks: [
        { id: "coverage", passed: true, evidence: "ok" },
        { id: "hierarchy", passed: true, evidence: "ok" },
        { id: "spatial", passed: true, evidence: "ok" },
        { id: "stage_checklists", passed: true, evidence: "ok" },
      ],
      referenceEvidence: [
        { reference: "reference", observation: "ok" },
        { reference: "reference-2", observation: "ok" },
        { reference: "reference-3", observation: "ok" },
        { reference: "reference-4", observation: "ok" },
      ],
    });
    store.edit(parent.id, "pass");
    await store.settled();

    const child = store.extractSubstrate(parent.id, "diner_holon");
    await store.settled();
    assert.equal(child.job?.status, "done", child.error);

    // Child primary reference (slot 0: "reference") must be inherited from parent's reference-4, and crop is slot 1 ("reference-2")
    const childRefs = store.referenceImages(child);
    assert.equal(childRefs.length, 2);
    assert.equal(childRefs[0]!.assetName, "reference");
    assert.ok(childRefs[0]!.label?.includes("reference-4"));
    assert.equal(childRefs[1]!.assetName, "reference-2");
    assert.equal((child.substratePatch as { lockedCameraName?: string } | undefined)?.lockedCameraName, "Holon_Main_Camera");
    assert.ok(executedCodes.at(-1)?.includes("Reference Camera 4"));

    // Verify substrateGuardCode generates camera lock check when lockedCameraName is provided
    const [guardBefore, guardAfter] = (substrateGuardCode as unknown as (patch?: string, cam?: string) => [string, string])(
      "Substrate_Reference_Patch",
      "Holon_Main_Camera",
    );
    assert.ok(guardBefore.includes("Holon_Main_Camera"));
    assert.ok(guardAfter.includes("_sub_camera_capture(_sub_locked_cam_name)"));
    const [unlockedBefore] = substrateGuardCode("Substrate_Reference_Patch");
    assert.ok(unlockedBefore.includes("_sub_locked_cam_name = None"));
    assert.ok(!unlockedBefore.includes("= null"));
  } finally {
    if (oldRefRoots === undefined) delete process.env.LOCAL_REFERENCE_ROOTS;
    else process.env.LOCAL_REFERENCE_ROOTS = oldRefRoots;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task 3: readCurrentPluginVersion dynamically detects updated package.json without stale cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "plugin-ver-"));
  try {
    const pkgPath = join(dir, "package.json");
    writeFileSync(pkgPath, JSON.stringify({ name: "uni-blender-scene", version: "0.5.0" }));
    const readVer = (managedLocal as unknown as { readCurrentPluginVersion?: (path?: string, force?: boolean) => string }).readCurrentPluginVersion;
    assert.equal(typeof readVer, "function");
    assert.equal(readVer!(pkgPath, true), "0.5.0");
    writeFileSync(pkgPath, JSON.stringify({ name: "uni-blender-scene", version: "0.6.0" }));
    assert.equal(readVer!(pkgPath, true), "0.6.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

