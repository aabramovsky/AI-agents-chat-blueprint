#!/bin/sh
set -eu
source_root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
target=''; archive_input=''; rollback=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) target=$2; shift 2;;
    --runtime-archive) archive_input=$2; shift 2;;
    --rollback) rollback=1; shift;;
    *) echo "Unknown argument: $1" >&2; exit 1;;
  esac
done
[ -n "$target" ] || { echo 'Usage: sh install.sh --target <chat-directory> [--runtime-archive <archive>] [--rollback]' >&2; exit 1; }
mkdir -p "$target/.local"
target=$(CDPATH= cd -- "$target" && pwd)
unset NODE_OPTIONS NODE_PATH
if [ "$rollback" = 1 ]; then
  node_rel=$(sed -n 's/^  "node": "\([^"]*\)",*$/\1/p' "$target/.local/installation.json")
  case "$node_rel" in ''|*..*|/*|*'\'*) echo 'Invalid current runtime selection' >&2; exit 1;; esac
  exec "$target/$node_rel" "$source_root/bootstrap/install.mjs" --target "$target" --rollback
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
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f1; else shasum -a 256 "$1" | cut -d ' ' -f1; fi; }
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
"$runtime/bin/node" "$source_root/bootstrap/install.mjs" --target "$target" --package "$source_root" --node "$runtime/bin/node"
# Only known files in this unique stage are removed, never recursive deletion.
rm "$archive" "$stage/$prefix/bin/node" "$stage/$prefix/LICENSE"
rmdir "$stage/$prefix/bin" "$stage/$prefix" "$stage"
