#!/usr/bin/env bash
# Regenerates web/src/generated from the Rust types.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
rm -f "$root"/web/src/generated/*.ts
"$root/scripts/cargo.sh" test export_bindings
# bun fmt fails when it has nothing to format.
if compgen -G "$root/web/src/generated/*.ts" > /dev/null; then
  cd "$root/web"
  bun fmt src/generated
fi
