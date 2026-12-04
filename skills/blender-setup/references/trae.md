# TRAE registration and refresh

Read for TRAE setup or refresh. Run `npm run install:trae` from the built plugin
root to install and enable the global plugin. Reload TRAE, open a scene workspace
outside the checkout, start a new chat and select `uni-blender-scene`. Verify
`blender-scene`, `scene_get` and `scene_view` are available. TRAE reads
`.trae-plugin/plugin.json`; its native `mcp` entry connects to the managed service.

For an already installed plugin with missing tools, use the setup Skill's
service diagnostics first, then refresh the MCP connection or start a new chat.
Preserve the existing `RUNS_ROOT` and scene ID; do not reinstall merely because
the host omits a tool. Verify the precise missing tool in the refreshed catalog.
