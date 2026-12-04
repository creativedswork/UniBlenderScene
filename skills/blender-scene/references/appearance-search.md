# Compare appearance candidates

Read during base materials, base lighting or appearance refinement when two or
three distinct corrections need a direct render comparison. Read
[appearance workflow](appearance-workflow.md) for phase permissions.
Propose candidates from current-stage evidence.

Submit candidates together with `scene_appearance_search`: descriptive `label`
and `mode: "leap"` with `code`, or `mode: "tweak"` with `tweaks`. The service
renders each from the checkpoint and includes the unchanged baseline.
Keep camera, frame, crop and render settings consistent. `materials_base`
preserves lighting; `lighting_base` and `appearance` permit material/light
feedback. Isolate one variable when diagnosing its effect; change both only
when the observed dependency requires it. Recheck global criteria and inspect
the selected full scene under both neutral and intended lighting.

Poll `scene_get images=none`, then read `images: "appearance"` once. Compare
valid previews against criteria and reference. Select `baseline` if none
improves it. For changes affecting a second angle, pass its paired
`referenceName` when starting the search and read `images=appearance` with
that `referenceName` before selecting. Submit `selection: { searchId, candidateId }` with
`appearanceSearch.id` and the selected candidate. Selection spends one edit
round. Inspect the full result and submit normal `scene_review` before another
edit or search. A candidate preview alone is not stage acceptance.
