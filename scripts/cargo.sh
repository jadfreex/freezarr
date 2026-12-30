#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
docker image inspect freezarr-dev > /dev/null 2>&1 || docker build -t freezarr-dev - < "$root/worker/Dockerfile.dev"
mkdir -p "$root/.cache/cargo"
exec docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/cargo \
  -v "$root/.cache/cargo:/cargo:z" -v "$root:/repo:z" -w /repo/worker freezarr-dev cargo "$@"
