#!/usr/bin/env bash
# Runs every check. Needs Docker and Bun.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)

"$root/scripts/cargo.sh" fmt --check
"$root/scripts/cargo.sh" clippy --all-targets -- -D warnings
# The export tests would leave web/src/generated unformatted; gen-types.sh runs them below.
"$root/scripts/cargo.sh" test -- --skip export_bindings

# The notices of what the binary links: they change with the dependencies.
bun "$root/scripts/notices.ts"
git -C "$root" --no-pager diff --stat --exit-code -- THIRD_PARTY_NOTICES

# The copy that goes into the image: the context of Docker is web/.
cmp "$root/LICENSE" "$root/web/LICENSE"

cd "$root/web"
bun install --frozen-lockfile
bun fmt --check
bun lint --max-warnings=0
bun check
bun test

"$root/scripts/gen-types.sh"
cd "$root"
git --no-pager diff --exit-code -- web/src/generated
# git diff does not see new files.
new=$(git ls-files --others --exclude-standard -- web/src/generated)
if [[ -n $new ]]; then
  printf 'Generated types missing from git:\n%s\n' "$new" >&2
  exit 1
fi
