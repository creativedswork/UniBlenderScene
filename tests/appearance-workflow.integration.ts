import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PNG } from "pngjs";
import type { AppearanceDiagnostic, AppearanceEvidence, AppearanceFinding } from "../src/service/appearance.js";

export async function testCoupledAppearancePipeline(
  call: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>,
  poll: (id: string, status?: string) => Promise<Record<string, any>>,
  root: string,
) {
  const primary = join(root, "appearance-primary.png");
  const auxiliary = join(root, "appearance-auxiliary.jpg");
  const image = new PNG({ width: 128, height: 128 });
  image.data.fill(255);
  await writeFile(primary, PNG.sync.write(image));
  // 128 × 128 gray JPEG to exercise reference decoding without another tool.
  await writeFile(auxiliary, Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCACAAIABAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AIgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAH/9k=", "base64"));
  const created = await call("scene_create", { prompt: "Coupled material and light fixture", references: [
    { local_path: primary, file_name: "appearance-primary.png", mime_type: "image/png", attachmentNumber: 1 },
    { local_path: auxiliary, file_name: "appearance-auxiliary.jpg", mime_type: "image/jpeg", attachmentNumber: 2 },
  ] });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const id = created.structuredContent!.id as string;
  await poll(id);
  const referenceEvidence = ["reference", "reference-2"].map(reference => ({ reference, observation: "Fixture checked" }));
  const referenceAnchors = [
    { id: "cube-box", description: "Cube crop", targetBox: [0.25, 0.25, 0.75, 0.75] },
    { id: "floor-box", description: "Floor crop", targetBox: [0, 0.75, 1, 1] },
  ];
  const targetId = "cube-light";
  const planned = await call("scene_plan", { sceneId: id, summary: "Cube under base and refined lights",
    steps: ["Assign semantic region", "Establish light", "Refine both"], visualThreshold: 85,
    criteria: [
      { id: "material", description: "Red cube region has suitable roughness", severity: "major" },
      { id: "coverage", description: "Cube and ground remain readable together", severity: "blocker", scope: "global" },
    ],
    graph: [{ id: "cube", label: "Cube", kind: "object", parentId: null, description: "Primitive",
      blenderObjectNames: ["RedCube"] }],
    assets: [{ nodeId: "cube", kind: "structure", reason: "Primitive test fixture" }],
    referenceAnchors,
    appearanceTargets: [{ id: targetId, criterionId: "coverage", reference: "reference-2",
      targetBox: referenceAnchors[0]!.targetBox, protectedBox: referenceAnchors[1]!.targetBox }],
    lightingHypotheses: [{ id: "key", targetIds: [targetId], visibility: "inferred", evidence: "The front receiver is lit." }],
    workflow: { stages: ["geometry", "composition", "materials_base", "lighting_base", "appearance", "final"].map(name =>
      ({ name, criterionIds: ["material"], budget: 1 })) },
  });
  assert.equal(planned.isError, undefined, JSON.stringify(planned.content));
  const graphReview = await call("scene_plan_review", { sceneId: id,
    checks: ["coverage", "hierarchy", "spatial", "stage_checklists"].map(name =>
      ({ id: name, passed: true, evidence: "Fixture checked" })), referenceEvidence });
  assert.equal(graphReview.isError, undefined);

  async function edit(code: string) {
    const output = await call("scene_edit", { sceneId: id, code });
    assert.equal(output.isError, undefined, JSON.stringify(output.content));
    return poll(id);
  }
  async function review(appearanceFindings?: AppearanceFinding[], expectedError?: RegExp) {
    const scene = await poll(id);
    const output = await call("scene_review", { sceneId: id, iteration: scene.iteration, inspectionId: scene.inspection.id,
      criteria: scene.expectedCriterionIds.map((criterionId: string) =>
        ({ id: criterionId, passed: true, evidence: "Fixture render inspected" })),
      observations: scene.expectedCriterionIds.map((criterionId: string) =>
        ({ criterionId, nodeId: "cube", target: "Readable", actual: "Fixture readable",
          referenceView: "reference-2", evidence: "Rendered PNG", sceneEvidence: "RedCube in runtime inventory" })),
      referenceEvidence: referenceEvidence.map(item => ({ ...item, matches: true })),
      ...(["composition", "final"].includes(scene.workflowState.phase) ? { referenceAlignment:
        referenceAnchors.map(anchor => ({ id: anchor.id, renderBox: anchor.targetBox, evidence: "Fixture crop" })) } : {}),
      ...(appearanceFindings ? { appearanceFindings } : {}),
      visualScore: 95, regressions: [], repairable: false, nextAction: "Continue" });
    if (expectedError) {
      assert.equal(output.isError, true);
      assert.match(JSON.stringify(output.content), expectedError);
    } else assert.equal(output.isError, undefined, JSON.stringify(output.content));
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

  async function requestEvidence(diagnostic?: AppearanceDiagnostic): Promise<AppearanceEvidence> {
    const before = (await call("scene_get", { sceneId: id, images: "none" })).structuredContent!;
    const inspection = before.inspection as { id: string };
    const response = await call("scene_appearance_evidence", { sceneId: id, inspectionId: inspection.id, targetId, diagnostic });
    assert.equal(response.isError, undefined, JSON.stringify(response.content));
    const rendered = await poll(id);
    assert.equal(rendered.iteration, before.iteration);
    assert.deepEqual(rendered.stageAllowances, before.stageAllowances);
    return rendered.inspection.appearanceEvidence[0] as AppearanceEvidence;
  }

  async function inspectEvidence(evidence: AppearanceEvidence): Promise<AppearanceFinding[]> {
    const response = await call("scene_get", { sceneId: id, images: "appearance_evidence", appearanceTargetId: targetId });
    assert.equal(response.isError, undefined, JSON.stringify(response.content));
    assert.ok(response.content.some(block => block.type === "image"));
    return [{ targetId, evidenceId: evidence.id, targetPassed: true, protectedPassed: true }];
  }

  await edit(await readFile("tests/scene.py", "utf8") + `
primary = bpy.context.scene.camera
primary.name = "Reference Camera 1"
auxiliary = primary.copy()
auxiliary.name = "Reference Camera 2"
auxiliary.location.x += 0.35
bpy.context.scene.collection.objects.link(auxiliary)
bpy.context.scene.render.resolution_x = bpy.context.scene.render.resolution_y = 128
`);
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
  await inspectBoth();
  const checkpoint = join(root, ".canova/runs", id, "current.blend");
  const beforeDiagnostic = await readFile(checkpoint);
  const beforeFailure = await poll(id);
  const invalidLight = await call("scene_appearance_evidence", { sceneId: id, inspectionId: beforeFailure.inspection.id, targetId,
    diagnostic: { kind: "lights_off", lightId: "key", objectNames: ["RedCube"] } });
  assert.equal(invalidLight.isError, undefined, JSON.stringify(invalidLight.content));
  const failed = await poll(id, "failed");
  assert.match(failed.error, /visible Blender light objects/);
  assert.deepEqual(await readFile(checkpoint), beforeDiagnostic);
  assert.deepEqual(failed.stageAllowances, beforeFailure.stageAllowances);
  const lightOff = await requestEvidence({ kind: "lights_off", lightId: "key", objectNames: ["Key"] });
  assert.equal(lightOff.columns[1]?.label, "Best previous render");
  await review([{ targetId, evidenceId: lightOff.id, targetPassed: true, protectedPassed: true }], /inspected evidence/);
  const findings = await inspectEvidence(lightOff);
  await review([{ ...findings[0]!, protectedPassed: false }], /passing findings for both regions/);
  const [lit, unlit] = lightOff.columns.slice(-2);
  assert.ok(lit!.target.p90 > unlit!.target.p90, JSON.stringify(lightOff.columns));
  assert.equal(lightOff.columns[0]!.target.p50, 115);
  assert.deepEqual(await readFile(checkpoint), beforeDiagnostic);
  findings[0]!.lightingAssessment = { lightId: "key", status: "supported", observation: "The target darkens with the key off." };
  const reviewedLight = await review(findings);
  const lightReview = (reviewedLight.reviews as { appearanceEvidence?: AppearanceEvidence[] }[]).at(-1);
  assert.deepEqual(lightReview?.appearanceEvidence?.[0]?.diagnostic, lightOff.diagnostic);
  assert.equal((await poll(id)).workflowState.phase, "appearance");
  const search = await call("scene_appearance_search", { sceneId: id, referenceName: "reference-2", candidates: [
    { mode: "leap", label: "Joint refinement", code: assertRestored + `
assert bpy.data.objects["Key"].data.energy == 1800
pbr = bpy.data.materials["Red"].node_tree.nodes.get("Principled BSDF")
assert abs(pbr.inputs["Emission Strength"].default_value - 0.4) < 0.001
pbr.inputs["Roughness"].default_value = 0.3
bpy.data.objects["Key"].data.energy = 1900
` }, { mode: "leap", label: "Light refinement", code: 'bpy.data.objects["Key"].data.energy = 2000' },
  ] });
  assert.equal(search.isError, undefined, JSON.stringify(search.content));
  const searched = await poll(id);
  const auxiliaryCandidates = await call("scene_get", { sceneId: id, images: "appearance", referenceName: "reference-2" });
  assert.equal(auxiliaryCandidates.content.filter(item => item.type === "image").length, 3);
  const selected = await call("scene_appearance_search", { sceneId: id, selection: {
    searchId: searched.appearanceSearch.id, candidateId: "candidate-1",
  } });
  assert.equal(selected.isError, undefined, JSON.stringify(selected.content));
  await poll(id);
  await inspectBoth();
  await review(findings, /inspected evidence/);
  const compositor = await requestEvidence({ kind: "compositor_off" });
  assert.equal(compositor.columns.at(-1)?.label, "Compositor off");
  const directory = join(dirname(checkpoint), dirname(compositor.file));
  const [withCompositor, withoutCompositor] = await Promise.all(["diagnostic-on.png", "diagnostic-off.png"].map(async file =>
    PNG.sync.read(await readFile(join(directory, file)))));
  assert.deepEqual([withCompositor!.width, withCompositor!.height], [withoutCompositor!.width, withoutCompositor!.height]);
  assert.ok(!withCompositor!.data.equals(withoutCompositor!.data), "Compositor diagnostic must change rendered pixels");
  await review(await inspectEvidence(compositor));
  await edit(assertRestored + "assert bpy.data.objects['Key'].data.energy == 1900\n");
  await inspectBoth(); await review(await inspectEvidence(await requestEvidence()));
  assert.equal((await poll(id)).stage, "completed");
  return { sceneId: id, stages: ["geometry", "composition", "materials_base", "lighting_base", "appearance", "final"],
    baseLightingRollback: true, materialLightFeedback: true, dualInspection: true, diagnosticCheckpointPreserved: true,
    boundAppearanceEvidence: true, auxiliaryAppearanceCandidates: true };
}
