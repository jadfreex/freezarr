#!/usr/bin/env bash
# Builds what a release of <tag> carries. It publishes nothing: .github/workflows/release.yml does.
#   scripts/release.sh v1.2.3 <empty folder for the files>
# It leaves the files there and the image ghcr.io/jadfreex/freezarr-web:1.2.3 in Docker.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
tag=${1:?usage: release.sh <tag> <folder>}
out=$(mkdir -p "${2:?usage: release.sh <tag> <folder>}" && cd "$2" && pwd)
version=${tag#v}
binary=freezarr-worker-x86_64-linux

"$root/scripts/cargo.sh" build --release --locked
built=$root/worker/target/release/freezarr-worker
said=$("$built" --version)
if [[ $tag != "v$version" || $said != "freezarr-worker $version "* ]]; then
  printf 'The tag is %s and the worker says "%s"\n' "$tag" "$said" >&2
  exit 1
fi
# It has to run on any Linux: nothing of it may be loaded from the system.
if ! ldd "$built" 2>&1 | grep -Eq 'statically linked|not a dynamic executable'; then
  echo 'The worker is not static' >&2
  exit 1
fi

cp "$built" "$out/$binary"
cp "$root/LICENSE" "$root/THIRD_PARTY_NOTICES" "$out/"
dev=freezarr-dev:$(sha256sum "$root/worker/Dockerfile.dev" | cut -c1-12)
docker run --rm "$dev" sh -c 'cat "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html"' \
  > "$out/COPYRIGHT-library.html"
(cd "$out" && sha256sum "$binary" > "$binary.sha256")

docker build -t "ghcr.io/jadfreex/freezarr-web:$version" "$root/web"
