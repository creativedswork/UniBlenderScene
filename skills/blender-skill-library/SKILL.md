---
name: blender-skill-library
description: Reuse and evolve verified scene guidance, Blender functions and checks. Use for library retrieval or evidence-backed maintenance; co-load blender-scene for execution.
---

# Scene Skill Library

Co-load [blender-scene](../blender-scene/SKILL.md) for scene execution and
approval. This Skill owns retrieval, evidence-backed lessons, shared candidate
versions, validation, activation and retirement across scene-production domains.
The library can store modeling helpers, material/light/camera setup functions,
render/export checks and diagnostic guidance when supported by verified cases.
The bundled numeric rewards currently cover spatial relationships; co-load
[blender-spatial](../blender-spatial/SKILL.md) for their specialized workflow.

The host owns interpretation, visual review and generalization. The service
captures cases, binds evidence, runs tests and controls the active local library.
Keep the user's task and delivery moving; do not invent acceptance, unseen image
reviews or new scene-edit grants to make a lesson pass.

## Load by library operation

For retrieval, use the steps below without loading the maintenance procedure.
When `learning.retrospectiveDue` or `learning.batchDue` is true, or the task
requests proposal, validation, activation or retirement, read
[library maintenance](references/maintenance.md) before that operation.
For numeric reward candidates, also co-load blender-spatial and use its scorer
contract. Library maintenance changes local learned versions, not packaged Skills.

## Before planning

1. Inspect `learning.skills` in scene responses. Call `scene_library_search` with
   scene/task terms to read relevant active instructions and code. Search again
   using domain terms such as lighting, camera, UV or scattering when needed.
2. Check applicability, limitations and validation mode. `host-review` is a host
   judgment; `blender-tests` proves only the executed fixtures. Neither proves
   that a new scene will resemble a reference without its own visual review.
3. Adapt relevant functions/checks through `scene_edit`; retain its plan,
   Provider, scope, checkpoint and review requirements. Never execute learned
   scene code by another bridge, shell Blender or direct file mutation.

## Complete the requested operation

After actual delivery verification, record every due retrospective before the
final reply. Consolidate only supported generalizations when a batch is due;
unrelated cases do not require a new rule. Executable candidates need behavior
fixtures, guidance needs cross-scene host review, and activation requires a
passing validation of the exact version. Use the maintenance procedure for
arguments, evidence binding, retries and retirement.

The local library lives under `RUNS_ROOT/experience-library/`, normally
`.canova/runs/experience-library/`. It survives service restarts. Activation
does not rewrite installed `SKILL.md` files, modify source code, publish a plugin
or grant credentials. Repository changes need the normal code/review workflow;
do not treat a learned entry as authorization to change the plugin in a later
scene task. If the service or host cannot perform learning, report the pending
step without claiming that knowledge was consolidated.
