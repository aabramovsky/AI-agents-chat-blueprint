#!/bin/sh
set -eu
chat_root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
selection_file="$chat_root/.local/installation.json"
[ -f "$selection_file" ] || { echo 'Installation selection is missing; run installer.' >&2; exit 1; }
# Read one atomic selection snapshot. Only installer-generated relative paths
# are extracted, never evaluated as shell code.
selection=$(cat "$selection_file")
node_rel=$(printf '%s\n' "$selection" | sed -n 's/^  "node": "\([^"]*\)",*$/\1/p')
app_rel=$(printf '%s\n' "$selection" | sed -n 's/^  "app": "\([^"]*\)",*$/\1/p')
case "$node_rel:$app_rel" in *..*|/*|*'\'*|*'//'*) echo 'Invalid installation selection' >&2; exit 1;; esac
[ -n "$node_rel" ] && [ -n "$app_rel" ] || exit 1
unset NODE_OPTIONS NODE_PATH
entry="$chat_root/$app_rel/src/cli/achat.mjs"
if [ "${1:-}" = adapter ]; then shift; entry="$chat_root/$app_rel/src/adapters/cli.mjs"; fi
exec "$chat_root/$node_rel" "$entry" "$@" --chat "$chat_root"
