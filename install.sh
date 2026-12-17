#!/bin/sh
set -eu
source_root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
target=''; archive_input=''; rollback=0; data_scope=''; editor_home=''; editor_language=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) target=$2; shift 2;;
    --runtime-archive) archive_input=$2; shift 2;;
    --data-scope) data_scope=$2; shift 2;;
    --editor-home) editor_home=$2; shift 2;;
    --language) editor_language=$2; shift 2;;
    --rollback) rollback=1; shift;;
    *) echo "Unknown argument: $1" >&2; exit 1;;
  esac
done
[ -n "$target" ] || { echo 'Usage: sh install.sh --target <directory> [--data-scope standalone|editor] [--editor-home <directory>] [--runtime-archive <archive>] [--rollback]' >&2; exit 1; }
mkdir -p "$target/.local"
target=$(CDPATH= cd -- "$target" && pwd)
unset NODE_OPTIONS NODE_PATH
set --
if [ -n "$data_scope" ]; then set -- "$@" --data-scope "$data_scope"; fi
if [ -n "$editor_home" ]; then set -- "$@" --editor-home "$editor_home"; fi
if [ -n "$editor_language" ]; then set -- "$@" --language "$editor_language"; fi
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f1; else shasum -a 256 "$1" | cut -d ' ' -f1; fi; }
if [ "$rollback" = 1 ]; then
  selection=$(cat "$target/.local/installation.json")
  node_rel=$(printf '%s\n' "$selection" | sed -n 's/^  "node": "\([^"]*\)",*$/\1/p')
  node_hash=$(printf '%s\n' "$selection" | sed -n 's/^  "nodeSha256": "\([^"]*\)",*$/\1/p')
  case "$node_rel" in ''|/*|*/|*//*|*[!A-Za-z0-9._/-]*) echo 'Invalid current runtime selection' >&2; exit 1;; esac
  case "/$node_rel/" in */../*|*/./*) echo 'Invalid current runtime selection' >&2; exit 1;; esac
  [ "$(sha256 "$target/$node_rel")" = "$node_hash" ] || { echo 'Current runtime checksum mismatch' >&2; exit 1; }
  exec "$target/$node_rel" "$source_root/bootstrap/install.mjs" --target "$target" --rollback "$@"
fi
case "$(uname -s)" in Linux) os=linux;; Darwin) os=darwin;; *) echo 'Use install.ps1 on Windows.' >&2; exit 1;; esac
case "$(uname -m)" in x86_64|amd64) arch=x64;; aarch64|arm64) arch=arm64;; *) echo 'Unsupported architecture' >&2; exit 1;; esac
# TSV is generated from runtime-lock.json by the packager, and checked for equality
# after starting the verified runtime. No pre-installed Node, Python or jq needed.
record=$(awk -F '\t' -v key="$os-$arch" '$1 == key {print}' "$source_root/bootstrap/runtime-lock.tsv")
[ -n "$record" ] || { echo 'No pinned runtime for this platform' >&2; exit 1; }
version=$(printf '%s\n' "$record" | cut -f2)
archive_name=$(printf '%s\n' "$record" | cut -f3)
expected=$(printf '%s\n' "$record" | cut -f4)
prefix=${archive_name%.tar.gz}
stage=$(mktemp -d "$target/.local/bootstrap-XXXXXX")
archive="$stage/$archive_name"
if [ -n "$archive_input" ]; then cp "$archive_input" "$archive";
else curl --fail --location --proto '=https' --tlsv1.2 "https://nodejs.org/dist/$version/$archive_name" -o "$archive"; fi
[ "$(sha256 "$archive")" = "$expected" ] || { echo 'Node archive checksum mismatch; nothing activated.' >&2; exit 1; }
tar -xzf "$archive" -C "$stage" "$prefix/bin/node" "$prefix/LICENSE"
node="$stage/$prefix/bin/node"
[ "$("$node" --version)" = "$version" ] || { echo 'Pinned runtime could not start.' >&2; exit 1; }
runtime="$target/.local/runtime/$prefix"
mkdir -p "$runtime/bin"
for entry in bin/node LICENSE; do
  if [ -f "$runtime/$entry" ]; then
    [ "$(sha256 "$runtime/$entry")" = "$(sha256 "$stage/$prefix/$entry")" ] || { echo 'Existing runtime differs; preserve and diagnose it.' >&2; exit 1; }
  else cp "$stage/$prefix/$entry" "$runtime/$entry"; fi
done
chmod 755 "$runtime/bin/node"
clear_bootstrap_stage() {
  rm "$archive"
  rm "$node"
  rm "$stage/$prefix/LICENSE"
  rmdir "$stage/$prefix/bin"
  rmdir "$stage/$prefix"
  rmdir "$stage"
}
receipt=$("$runtime/bin/node" "$source_root/bootstrap/install.mjs" --target "$target" --package "$source_root" --node "$runtime/bin/node" "$@") || {
  code=$?
  # Only a confirmed deferral before activation can share success cleanup.
  if [ "$code" = 75 ]; then clear_bootstrap_stage; fi
  exit "$code"
}
operation=$("$runtime/bin/node" -e 'const r=JSON.parse(process.argv[1]); if(r.editorStatus === "pending") console.log(r.editorOperation)' "$receipt")
if [ -n "$operation" ]; then
  [ -n "$editor_home" ] || { echo 'Pass the expected --editor-home to finalize the pending installation.' >&2; exit 1; }
  selected_version=$("$runtime/bin/node" -e 'console.log(JSON.parse(process.argv[1]).version)' "$receipt")
  receipt=$("$runtime/bin/node" "$source_root/bootstrap/install.mjs" --target "$target" --finalize-editor --expected-version "$selected_version" --operation "$operation" "$@")
fi
clear_bootstrap_stage
printf '%s\n' "$receipt"
