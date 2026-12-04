# Maintain the local experience library

Read for a due retrospective/batch or explicit proposal, validation, activation
or retirement. Scene execution and approval remain with blender-scene.

## Record a retrospective

Final export captures a case and sets `learning.retrospectiveDue`. Successful
edit scripts remain in the scene's `scripts/`. For an older export,
`scene_experience` with only `sceneId` prepares the case.

After actual delivery verification and before the final reply, call
`scene_experience` with the current `learning.case.fingerprint`, a unique
`requestId` and:

- Failure, supported cause, effective repair and what was actually verified.
- Applicability and limits, including unsuccessful methods that clarify scope.
- Actual scene-local images, reports and scripts. The service stores immutable
  hash-addressed copies; this operation does not commit scenes/references or
  send them to a Provider.
- `acceptedDifferences` only for explicit user acceptance. Delivery, completed
  or best-effort status does not imply acceptance.
- `verified` for supported repair, `observation` for unresolved diagnosis, or
  `preference` for task/user-specific choice. A repair verified within a
  best-effort result does not verify all its criteria.

Retry identical input with the same request ID. If the fingerprint changes,
reread the case and evidence before recording again.

## Propose a shared candidate

When `learning.batchDue` is true, retrieve candidates with
`scene_library_search includeCandidates=true`; this normally means unused
verified lessons from at least three distinct scenes. A reproducible important
bug can justify earlier consolidation. Group recurring lessons with evidence;
do not generalize unrelated cases or promote observations/preferences.

Use `scene_skill_propose` with a stable descriptive `key`, source lesson IDs,
tags, conditions, limits and concise instructions. Kinds are `guidance`,
`blender_function`, `check` or `spatial_score`. Refine an existing owning key
instead of duplicating it. Keep scene names, art-direction numbers, personal
paths, credentials and user approvals out of shared rules/code.

Executable candidates require Python and at least one positive and one
counterexample ordinary `unittest.TestCase` fixture, receiving the module as
`skill`. Assert supported behavior and the repaired failure, including parent
transforms or invalid inputs where relevant. Empty, skipped or expected-failure
suites do not qualify.

## Validate, activate or retire

Call `scene_skill_validate` with scene ID, candidate ID, exact candidate hash
and `replays` covering every source lesson. Describe applicability and the case
comparison; keep failed comparisons failed.

Code runs in disposable Blender scenes on SceneStore's queue. Poll
`scene_get images=none`, then inspect `skillValidation` and the complete fixture
report through `scene_library_search includeCandidates=true`. The task scene
is restored; no edit budget or approval is added. Code has Blender OS
permissions and is not sandboxed.

Guidance requires host review across at least two distinct scenes, including
an applicable case and a counterexample establishing its boundary. Record
`host-review`, not deterministic Blender verification.

Activate only an exact version whose latest validation passes, using
`scene_skill_activate action=activate`. Proposal does not replace the active
version. Keep failed candidates out of ordinary retrieval. Retire disproven
entries while preserving evidence; rollback can activate an earlier version
whose latest validation still passes. Spatial candidates additionally use the
blender-spatial scorer contract, inherited regressions and cross-scene gates.

Verify the recorded operation and exact validation/activation state. Report a
pending or failed maintenance step accurately; local activation does not edit
packaged `SKILL.md`, publish a plugin or authorize repository changes.
