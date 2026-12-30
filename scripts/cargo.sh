#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
image=freezarr-dev:$(sha256sum "$root/worker/Dockerfile.dev" | cut -c1-12)
docker image inspect "$image" > /dev/null 2>&1 || docker build -t "$image" - < "$root/worker/Dockerfile.dev" >&2
mkdir -p "$root/.cache/cargo"
exec docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/cargo \
  -v "$root/.cache/cargo:/cargo:z" -v "$root:/repo:z" -w /repo/worker "$image" cargo "$@"
