#!/usr/bin/env bash
# The whole of freezarr against real apps in throwaway containers. It downloads about
# 5 GB of images and asks the public catalogs. All of it takes more than 10 minutes.
#
#   scripts/e2e/run.sh            every case
#   scripts/e2e/run.sh <case>...  only those
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export TMPDIR=/var/tmp
exec bun "$here/run.ts" "$@"
