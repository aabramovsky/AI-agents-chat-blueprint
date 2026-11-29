#!/bin/sh
# Never return the harness's blocking exit code on our own failure.
chat=$1; agent=$2
selection=$(cat "$chat/.local/installation.json" 2>/dev/null) || exit 0
node_rel=$(printf '%s\n' "$selection" | sed -n 's/^  "node": "\([^"]*\)",*$/\1/p')
app_rel=$(printf '%s\n' "$selection" | sed -n 's/^  "app": "\([^"]*\)",*$/\1/p')
case "$node_rel:$app_rel" in *..*|/*|*'\'*|:*) exit 0;; esac
unset NODE_OPTIONS NODE_PATH
"$chat/$node_rel" "$chat/$app_rel/src/adapters/cli.mjs" hook --chat "$chat" --as "$agent" 2>/dev/null
exit 0
