# Present checkpoints and verify delivery

Read when preparing a structural preview or exporting a reviewed result.
Use the returned `workflowState.presentation` phase, purpose, source and iteration.

## Structural previews

For an `awaiting_review` structural checkpoint, show the neutral gray main image;
composition also needs the five review views. The selected checkpoint can be
older than the latest work. Use `scene_preview`, then poll `scene_get` with
`images: "none"` for review assets. In an MCP Apps host, verify tree selection
and orbit in the bundled viewer; in a CLI, present the returned review links.

Preview preparation leaves workflow and approval unchanged. Work previews can
show geometry revisions before confirmation. Gray materials and neutral studio
lighting apply to an export copy; preserve source materials and lights in the
working `.blend`. Retry missing views with `scene_review_views`; rerun
`scene_preview` after an upgrade when its source, phase or iteration cache is
stale. Missing gray evidence is not a reason to substitute an old or colored
working image.

For passing composition with purpose `confirmation`, wait for explicit
`scene_review_decision` approval. Structural repair after a frozen stage needs
the finite scoped revision workflow. A legacy `best_effort` result with purpose
`work` remains a draft with reported differences.

## Export

When presentation purpose is `delivery`, call `scene_export` to package the
reviewed checkpoint. The default export selects and bakes visible static
diffuse receivers for the browser preview when eligible. Use `scene_bake`
first if the delivery calls for specific receivers. Poll
`scene_get images=none` for export completion and a non-null `renderUrl`.
Retain the reviewed source checkpoint.

In an MCP Apps host, call `scene_view` through the chat's MCP connection and
verify that the interactive preview actually opens before claiming it does.
If opening fails, recover through blender-setup and retry the same scene ID.
Include the returned GLB, Blender file and render links; report a persistent
preview error with those links. A CLI without MCP Apps can deliver inspected
render/files while explaining that interactive viewing needs a supported host.
Track export/viewer failures as delivery issues outside scene edit budgets.

## Verify the actual viewer

Delivered appearance defaults to ThreeRT when the native client is available;
Three.js provides browser fallback and gray structural review. For each viewer
iteration, verify the active backend, reset to the planned camera, and compare
its screenshot with the reviewed Blender render and the original reference at
the same crop. Recheck anchors, planned lighting effects, prominent materials,
light/shadow regions and compatible auxiliary depth/occlusion through orbit.

Use the bundled viewer rather than a GLB-only page, which omits render-profile,
lighting and atmosphere settings. Record checkpoint iteration, export version,
backend and engine version with the screenshot. Verify Three.js and ThreeRT
separately when delivering both; one backend's result does not prove the other.

When color or emission differs, use Blender code guidance's export color checks
before modifying reviewed source lights. Keep the source unchanged during
conversion diagnosis and disclose crop/display-transform or backend limits.
Completion requires actual export and viewer evidence within host capabilities,
followed by any pending scene-library retrospective before the final reply.
