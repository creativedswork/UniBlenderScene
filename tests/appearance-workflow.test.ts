import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BlenderClient } from "../src/service/blender.js";
import { activeCriterionIds, validStageOrder } from "../src/service/appearance-workflow.js";
import { SceneStore, type Plan, type Scene, type Review } from "../src/service/store.js";
import { createMcpServer } from "../src/service/server.js";

const plan: Plan = {
  summary: "Material and illumination workflow fixture", steps: ["Establish", "Light", "Refine"], visualThreshold: 85,
  criteria: [
    { id: "detail", description: "Visible material regions", severity: "major" },
    { id: "coverage", description: "Foreground and background remain readable", severity: "blocker", scope: "global" },
    { id: "contrast", description: "Focal contrast remains visible", severity: "major", scope: "global" },
  ],
  graph: [{ id: "cube", label: "Cube", kind: "object", parentId: null, description: "Fixture", blenderObjectNames: ["Cube"] }],
  assets: [{ nodeId: "cube", kind: "structure", reason: "Primitive fixture" }],
  workflow: { stages: [
    { name: "composition", criterionIds: ["detail"], budget: 1 },
    { name: "materials_base", criterionIds: ["detail"], budget: 1 },
    { name: "lighting_base", criterionIds: ["detail"], budget: 1 },
    { name: "appearance", criterionIds: ["detail"], budget: 3 },
    { name: "final", criterionIds: ["detail"], budget: 1 },
  ] },
};

class FixtureBlender extends BlenderClient {
  value = "fixture";
  override async execute(code: string) {
    for (const line of code.split("\n")) {
      const save = line.match(/save_as_mainfile\(filepath=(".*")\)/);
      if (save) writeFileSync(JSON.parse(save[1]!), this.value);
      const render = line.match(/render\.filepath = (".*")/);
      if (render) writeFileSync(JSON.parse(render[1]!), "png");
    }
    return { objects: [], camera: "Camera" };
  }
}

async function fixture() {
  const blender = new FixtureBlender();
  const root = mkdtempSync(join(tmpdir(), "appearance-workflow-"));
  const store = new SceneStore(root, blender);
  const scene = store.create("A cube");
  await store.settled();
  store.plan(scene.id, structuredClone(plan));
  store.reviewGraph(scene.id, { checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map(id =>
    ({ id, passed: true, evidence: "Fixture checked" })), referenceEvidence: [] });
  return { store, scene, blender, root };
}

function review(store: SceneStore, scene: Scene, passedIds: string[]): Review {
  const ids = activeCriterionIds(scene.plan!.criteria, scene.plan!.workflow!.stages[scene.workflowIndex!]);
  return { iteration: scene.iteration, inspectionId: scene.inspection!.id,
    criteria: ids.map(id => ({ id, passed: passedIds.includes(id), evidence: "Fixture verdict" })),
    observations: ids.map(id => ({ criterionId: id, nodeId: "cube", target: "Readable", actual: "Fixture",
      evidence: "PNG", sceneEvidence: "Inventory", reason: "Difference", correction: "Restore", acceptance: "Rerender" })),
    visualScore: 80, regressions: [], repairable: true, nextAction: "Refine appearance" };
}

test("stage sequences separate the new workflow from saved legacy plans", () => {
  assert.equal(validStageOrder(["geometry", "composition", "materials_base", "lighting_base", "appearance", "final"]), true);
  assert.equal(validStageOrder(["composition", "materials", "lighting", "final"]), true);
  assert.equal(validStageOrder(["composition", "materials_base", "appearance", "final"]), false);
  assert.equal(validStageOrder(["composition", "lighting_base", "materials_base", "appearance", "final"]), false);
  assert.equal(validStageOrder(["composition", "materials_base", "lighting_base", "materials", "appearance", "final"]), false);
});

test("new appearance plans require explicit scene-wide criteria and composition approval", async () => {
  const { store, scene } = await fixture();
  const withoutGlobal = structuredClone(plan);
  withoutGlobal.criteria.forEach(criterion => delete criterion.scope);
  const invalid = store.create("Missing global criteria"); await store.settled();
  assert.throws(() => store.plan(invalid.id, withoutGlobal), /global criteria/);
  scene.workflowIndex = 1;
  assert.throws(() => store.edit(scene.id, "pass"), /composition approval/);
});

test("MCP dual inspection is bound to the current iteration and survives a restart", async () => {
  const { store, scene, blender, root } = await fixture();
  scene.workflowIndex = 1; scene.compositionApproved = true;
  store.edit(scene.id, "pass"); await store.settled();
  const server = createMcpServer(store, "http://localhost");
  const client = new Client({ name: "appearance-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  try {
    assert.throws(() => store.review(scene.id, review(store, scene, ["detail"])), /material_diagnostic/);
    const diagnostic = await client.callTool({ name: "scene_get", arguments: { sceneId: scene.id, images: "material_diagnostic" } }) as CallToolResult;
    assert.ok(diagnostic.content.some(block => block.type === "image"));
    assert.throws(() => store.review(scene.id, review(store, scene, ["detail"])), /images=render/);
    await client.callTool({ name: "scene_get", arguments: { sceneId: scene.id, images: "render" } });
    const reopened = new SceneStore(root, blender);
    assert.equal(reopened.get(scene.id).inspection!.inspectedEvidence!.materialDiagnostic, true);
    const passing = { ...review(store, scene, ["detail"]), visualScore: 90 };
    store.review(scene.id, passing);
    assert.equal(store.workflowState(scene).phase, "lighting_base");
    store.edit(scene.id, "pass"); await store.settled();
    assert.deepEqual(store.snapshot(scene, "http://localhost").expectedCriterionIds, ["detail", "coverage", "contrast"]);
    assert.throws(() => store.review(scene.id, review(store, scene, ["detail", "coverage", "contrast"])), /material_diagnostic/);
    assert.equal(scene.stageAllowances!.materials_base!.spent, 1);
    assert.equal(scene.stageAllowances!.lighting_base!.spent, 1);
  } finally {
    await client.close(); await server.close();
  }
});

test("local gains cannot promote a checkpoint with a newly failed global criterion", async () => {
  const { store, scene, blender } = await fixture();
  scene.workflowIndex = 3; scene.compositionApproved = true;
  blender.value = "readable baseline";
  store.edit(scene.id, "pass"); await store.settled();
  store.recordAppearanceInspection(scene, "materialDiagnostic"); store.recordAppearanceInspection(scene, "sceneRender");
  store.review(scene.id, review(store, scene, ["coverage", "contrast"]));
  assert.equal(scene.best!.iteration, 1);
  blender.value = "local gain but globally dark";
  store.edit(scene.id, "pass"); await store.settled();
  store.recordAppearanceInspection(scene, "materialDiagnostic"); store.recordAppearanceInspection(scene, "sceneRender");
  const input = review(store, scene, ["detail", "contrast"]);
  // Fewer node failures and a higher score must not mask lost global coverage.
  input.visualScore = 99;
  store.review(scene.id, input);
  assert.equal(scene.best!.iteration, 1);
  assert.equal(readFileSync(store.path(scene, "current.blend"), "utf8"), "readable baseline");
  assert.equal(scene.reviews.at(-1)!.criteria.find(item => item.id === "coverage")!.passed, false);
  assert.equal(scene.stageAllowances!.appearance!.spent, 2);
});

test("a passing global criterion cannot compensate for losing a protected appearance region", async () => {
  const { store, scene, blender } = await fixture();
  scene.workflowIndex = 3;
  scene.compositionApproved = true;
  scene.plan!.appearanceTargets = [{ id: "cube", criterionId: "detail", reference: "reference",
    targetBox: [0.25, 0.25, 0.75, 0.75], protectedBox: [0, 0.75, 1, 1] }];
  for (const [protectedPassed, checkpoint, criteria] of [
    [true, "protected floor", ["detail", "coverage"]],
    [false, "lost floor", ["coverage", "contrast"]],
  ] as const) {
    blender.value = checkpoint;
    store.edit(scene.id, "pass");
    await store.settled(scene.id);
    store.recordAppearanceInspection(scene, "materialDiagnostic");
    store.recordAppearanceInspection(scene, "sceneRender");
    const evidenceId = randomUUID();
    scene.inspection!.appearanceEvidence = [{ id: evidenceId, targetId: "cube", file: scene.render!,
      columns: [], inspected: true }];
    store.review(scene.id, { ...review(store, scene, [...criteria]), visualScore: protectedPassed ? 80 : 99,
      appearanceFindings: [{ targetId: "cube", evidenceId, targetPassed: true, protectedPassed }] });
  }
  assert.equal(scene.best!.iteration, 1);
  assert.equal(readFileSync(store.path(scene, "current.blend"), "utf8"), "protected floor");
});
