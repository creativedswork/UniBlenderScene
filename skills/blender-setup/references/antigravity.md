# Antigravity registration

Read for Antigravity setup or refresh. From a built checkout or extracted release
ZIP, run `npm run install:antigravity` to install the native Antigravity bundle
to `~/.gemini/config/plugins/uni-blender-scene` (set `ANTIGRAVITY_HOME` to
target another config directory). The installer stages `.antigravity-plugin/plugin.json`
as root `plugin.json`, places `mcp_config.json`, `rules/AGENTS.md`,
`agents/*.md`, and shared `skills/`, preserves existing `mcp_config.json`
environment overrides on reinstall, and leaves `~/.gemini/config/config.json`
untouched.

Antigravity automatically discovers plugins under `~/.gemini/config/plugins/`
and namespaces the bundled server as `uni-blender-scene_mcp` (keeping prefixed
`mcp_<server>_<tool>` names within the 64-character tool name limit).
Open a separate scene workspace outside the plugin checkout, start a new chat,
and verify that `blender-scene`, `scene_get`, `scene_view`, and
`scene_appearance_evidence` are available.
To enable or disable the plugin, use Antigravity's Customizations UI rather than
hand-editing `config.json`.
