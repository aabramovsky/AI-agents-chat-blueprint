#!/bin/sh
set -eu
editor_root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$editor_root/chat.sh" editor "$@"
