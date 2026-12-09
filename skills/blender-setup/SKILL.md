---
name: blender-setup
description: Set up the UniBlenderScene bridge, MCP service and host connection. Use for installation or missing service prerequisites; use blender-scene for scene production.
---

# Set up UniBlenderScene

Resolve the installed plugin root and active host before selecting commands.
Check Node.js 22 or later and a dedicated Blender 4.5 or later installation;
do not attach to the user's working scene. Preserve existing `RUNS_ROOT` and
scene IDs during setup and recovery.

## Load the selected setup path

| Need | Read |
| --- | --- |
| First-time installation and prerequisites | [Quick start](../../docs/quick-start.md) |
| Codex registration | [Codex](references/codex.md) |
| Claude Code registration | [Claude Code](references/claude-code.md) |
| Cursor registration | [Cursor](references/cursor.md) |
| TRAE registration or refresh | [TRAE](references/trae.md) |
| Antigravity registration | [Antigravity](references/antigravity.md) |
| ChatGPT web or remote HTTP deployment | [Remote HTTP](references/remote-http.md) |
| Service configuration, port ownership, migration or launcher diagnostics | [Operations](../../docs/operations.md), only the relevant section |

Load only the active host's reference, and only when registration or refresh is
needed; routine service diagnostics do not require every host's instructions.

For a source checkout, run `npm ci` and `npm run build` from the plugin root.
Use the local launcher for a managed local service. Verify `/health` for HTTP
availability and the host's callable tool catalog. A completed authorized
`scene_create` job verifies Blender connectivity; health alone does not.
When resuming an existing scene, use the launcher's `SCENE_ID` check and
`scene_get` before creating another test scene.

## Start or recover the connection

For local startup after installation and build, run
`node --import tsx scripts/start-local.ts` from the plugin root. It starts or
reuses its own dedicated bridge and MCP service, checks the full tool catalog,
array schema compatibility and agreement with the checkout version, and keeps
logs/PIDs in `RUNS_ROOT/.service/`. When resuming, preserve the existing
`RUNS_ROOT`; set `SCENE_ID` to verify that scene is readable. The launcher uses a
loopback-only unauthenticated service and does not submit scene edit jobs. Read
[operations](../../docs/operations.md) for configuration and process ownership.

For missing tools, first use the host's tool discovery when available. For a
Codex-managed service, check the logs in `RUNS_ROOT/.service/` and reconnect
Codex. For a manually managed service, run the launcher above with the existing
`RUNS_ROOT`. Missing `scene_plan`, `scene_review` and `scene_export` while other
tools remain visible can result from tuple array schemas; the launcher reports
the affected tool and field. Correct the reported service problem before
reconnecting the host. Restart an owned service only when no scene job is queued
or running; preserve `RUNS_ROOT` and scene IDs. If the launcher passes but the
host still omits tools, refresh its MCP connection or start a new chat, then
verify the host tool list again. If recovery fails, report the missing tool,
launcher error and whether the host or server lacks it. Do not write an
alternative HTTP client or modify plugin source during scene production unless
the user requests that work.

Do not place credentials in manifests or Git. Ask the operator to supply secrets
through their connection settings. Stop if the host cannot reach Blender or
cannot display image evidence; report the missing prerequisite.
After recovery, verify the host exposes the required tools and resume the
original scene through [blender-scene](../blender-scene/SKILL.md). Report
installation, service availability, tool discovery and Blender execution as
separate verified states.
