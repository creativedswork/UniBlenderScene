import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export async function testCoupledAppearancePipeline(
  call: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>,
  poll: (id: string, status?: string) => Promise<Record<string, any>>,
  root: string,
) {
  const created = await call("scene_create", { prompt: "Coupled material and light fixture" });
  const id = created.structuredContent!.id as string;
  await poll(id);
  const planned = await call("scene_plan", { sceneId: id, summary: "Cube under base and refined lights",
    steps: ["Assign semantic region", "Establish light", "Refine both"], visualThreshold: 85,
    criteria: [
      { id: "material", description: "Red cube region has suitable roughness", severity: "major" },
      { id: "coverage", description: "Cube and ground remain readable together", severity: "blocker", scope: "global" },
    ],
    graph: [{ id: "cube", label: "Cube", kind: "object", parentId: null, description: "Primitive",
      blenderObjectNames: ["RedCube"] }],
    assets: [{ nodeId: "cube", kind: "structure", reason: "Primitive test fixture" }],
    workflow: { stages: ["geometry", "composition", "materials_base", "lighting_base", "appearance", "final"].map(name =>
      ({ name, criterionIds: ["material"], budget: 1 })) },
  });
  assert.equal(planned.isError, undefined, JSON.stringify(planned.content));
  const graphReview = await call("scene_plan_review", { sceneId: id,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map(name =>
      ({ id: name, passed: true, evidence: "Fixture checked" })), referenceEvidence: [] });
  assert.equal(graphReview.isError, undefined);

  async function edit(code: string) {
    const output = await call("scene_edit", { sceneId: id, code });
    assert.equal(output.isError, undefined, JSON.stringify(output.content));
    return poll(id);
  }
  async function review() {
    const scene = await poll(id);
    const output = await call("scene_review", { sceneId: id, iteration: scene.iteration, inspectionId: scene.inspection.id,
      criteria: scene.expectedCriterionIds.map((criterionId: string) =>
        ({ id: criterionId, passed: true, evidence: "Fixture render inspected" })),
      observations: scene.expectedCriterionIds.map((criterionId: string) =>
        ({ criterionId, nodeId: "cube", target: "Readable", actual: "Fixture readable",
          evidence: "Rendered PNG", sceneEvidence: "RedCube in runtime inventory" })),
      visualScore: 95, regressions: [], repairable: false, nextAction: "Continue" });
    assert.equal(output.isError, undefined, JSON.stringify(output.content));
    return output.structuredContent!;
  }
  async function inspectBoth() {
    const file = join(root, ".canova/runs", id, "current.blend");
    const before = await readFile(file);
    const neutral = await call("scene_get", { sceneId: id, images: "material_diagnostic" });
    const intended = await call("scene_get", { sceneId: id, images: "render" });
    assert.equal(neutral.isError, undefined, JSON.stringify(neutral.content));
    assert.equal(intended.isError, undefined);
    const n = neutral.content.find(block => block.type === "image");
    const s = intended.content.find(block => block.type === "image");
    assert.ok(n && s);
    assert.notEqual(n.data, s.data, "Neutral and intended illumination must produce separate evidence");
    assert.deepEqual(await readFile(file), before, "Diagnostic inspection must not modify the checkpoint");
  }

  await edit(await readFile("tests/scene.py", "utf8"));
  await review(); await poll(id);
  await edit("pass");
  await review(); await poll(id);
  const approval = await call("scene_review_decision", { sceneId: id, approved: true });
  assert.equal(approval.isError, undefined);
  const illegal = await call("scene_edit", { sceneId: id, code: 'bpy.data.objects["Key"].data.energy += 100' });
  assert.equal(illegal.isError, undefined);
  const rolledBack = await poll(id, "failed");
  assert.match(rolledBack.error, /frozen lighting/);
  assert.equal(rolledBack.stageAllowances.materials_base.spent, 0);
  await edit('bpy.data.materials["Red"].node_tree.nodes.get("Principled BSDF").inputs["Roughness"].default_value = 0.6');
  const uninspected = await call("scene_review", { sceneId: id, iteration: (await poll(id)).iteration,
    inspectionId: (await poll(id)).inspection.id, criteria: [{ id: "material", passed: true, evidence: "Fixture" }],
    observations: [{ criterionId: "material", nodeId: "cube", target: "Red", actual: "Red", evidence: "PNG", sceneEvidence: "Inventory" }],
    visualScore: 95, regressions: [], repairable: false, nextAction: "Continue" });
  assert.equal(uninspected.isError, true);
  await inspectBoth(); await review();
  assert.equal((await poll(id)).workflowState.phase, "lighting_base");
  const assertRestored = `
assert not any(o.name.startswith("Material diagnostic") for o in bpy.context.scene.objects)
assert not any(w.name.startswith("Material diagnostic") for w in bpy.data.worlds)
assert not bpy.data.objects["Key"].hide_render
`;
  await edit(assertRestored + `
bpy.data.objects["Key"].data.energy = 1800
pbr = bpy.data.materials["Red"].node_tree.nodes.get("Principled BSDF")
pbr.inputs["Emission Color"].default_value = (0.05, 0.0, 0.0, 1)
pbr.inputs["Emission Strength"].default_value = 0.4
`);
  await inspectBoth(); await review();
  assert.equal((await poll(id)).workflowState.phase, "appearance");
  await edit(assertRestored + `
assert bpy.data.objects["Key"].data.energy == 1800
pbr = bpy.data.materials["Red"].node_tree.nodes.get("Principled BSDF")
assert abs(pbr.inputs["Emission Strength"].default_value - 0.4) < 0.001
pbr.inputs["Roughness"].default_value = 0.3
bpy.data.objects["Key"].data.energy = 1900
`);
  await inspectBoth(); await review();
  await edit(assertRestored + "assert bpy.data.objects['Key'].data.energy == 1900\n");
  await inspectBoth(); await review();
  assert.equal((await poll(id)).stage, "completed");
  return { sceneId: id, stages: ["geometry", "composition", "materials_base", "lighting_base", "appearance", "final"],
    baseLightingRollback: true, materialLightFeedback: true, dualInspection: true, diagnosticCheckpointPreserved: true };
}
