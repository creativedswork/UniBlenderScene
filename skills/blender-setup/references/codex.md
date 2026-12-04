# Codex registration

Read for Codex setup or a desktop connection refresh. Use the resolved installed
plugin root and preserve the existing service state.

For Desktop, install the release ZIP as a local marketplace source and start
a local chat. Use `.agents/plugins/marketplace.json` and portable root manifests.
The stdio entry starts or reuses the dedicated bridge/service and looks for
Node on the desktop PATH, `/opt/homebrew/bin` and `/usr/local/bin`. Make Node.js
22+ available to that process when an interactive-shell-only install is invisible.
Preserve `RUNS_ROOT` in `~/.canova/.env` before reconnecting. If a manual service
owns the port, use the operations guide's migration procedure.

Verify callable scene tools in the actual chat connection. Plugin installation
does not by itself verify tool discovery or Blender execution.
