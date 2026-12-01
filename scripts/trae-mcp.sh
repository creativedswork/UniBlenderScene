#!/bin/sh
set -eu

plugin_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec "$plugin_root/scripts/codex-mcp.sh" \
  --import "$plugin_root/node_modules/tsx/dist/loader.mjs" \
  "$plugin_root/scripts/codex-mcp.ts" "$@"
