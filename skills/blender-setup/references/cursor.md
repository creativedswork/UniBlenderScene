# Cursor registration

Read for Cursor setup. For Desktop, run `npm run install:cursor` from a built
checkout or extracted release ZIP, then reload Cursor. The installer copies
shared Skills, rules and subagents to
`~/.cursor/plugins/local/uni-blender-scene` and registers the global MCP
connection in `~/.cursor/mcp.json`. The installed local manifest omits
`mcpServers` to avoid a duplicate server. Desktop's global registration is
required for MCP Apps inline previews.

For CLI (`agent`), pass `--plugin-dir /absolute/path/to/UniBlenderScene` directly.
Both use the shared managed local service. Verify the actual host tool catalog
and preview capability; CLI discovery does not prove Desktop registration.
