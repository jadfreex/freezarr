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

docker build -t "ghcr.io/jadfreex/freezarr-web:$version" \
  --build-arg VERSION="$version" \
  --build-arg REVISION="$(git -C "$root" rev-parse HEAD)" \
  --build-arg CREATED="$(git -C "$root" log -1 --format=%cI)" \
  "$root/web"

# The notices of the image list the packages it holds.
packages=$(docker run --rm --network none "ghcr.io/jadfreex/freezarr-web:$version" cat /lib/apk/db/installed |
  awk -F: '/^$/ { if (p) print p, v, l, c, o; p = "" }
    { x = substr($0, 3) } /^P:/ { p = x } /^V:/ { v = x } /^L:/ { l = x } /^c:/ { c = x } /^o:/ { o = x }
    END { if (p) print p, v, l, c, o }' | sort)
listed=$(sed -nE 's#^\| ([^ ]+) +\| ([^ ]+) +\| (.*[^ ]) +\| <.*/tree/([0-9a-f]+)/main/([^>]+)> +\|$#\1 \2 \3 \4 \5#p' \
  "$root/web/THIRD_PARTY_NOTICES.md" | sort)
if [[ -z $packages ]] || ! diff <(echo "$listed") <(echo "$packages") >&2; then
  echo 'web/THIRD_PARTY_NOTICES.md does not list the packages of the image' >&2
  exit 1
fi
