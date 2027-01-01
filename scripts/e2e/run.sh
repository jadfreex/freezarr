#!/usr/bin/env bash
# The whole of freezarr against real apps in throwaway containers. It downloads about
# 5 GB of images and asks the public catalogs. All of it takes more than 10 minutes.
#
#   scripts/e2e/run.sh              every case
#   scripts/e2e/run.sh <case>...    only those
#   scripts/e2e/run.sh --packaged   with the image, the release binary and the library behind SSH
#                                   instead of the code; it also takes cases
#   scripts/e2e/run.sh --apps       the apps, a library host and a proxy to follow docs/install.md
#                                   by hand; it stays up until it is stopped
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export TMPDIR=/var/tmp
exec bun "$here/run.ts" "$@"
