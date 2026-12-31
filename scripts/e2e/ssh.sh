#!/usr/bin/env bash
# The test of the worker over real SSH, with the key that can only start the agent. Everything
# happens in a throwaway container without a network. Needs Docker.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
image=freezarr-sshd:$(sha256sum "$root/scripts/e2e/sshd.Dockerfile" | cut -c1-12)
docker image inspect "$image" > /dev/null 2>&1 || docker build -t "$image" - < "$root/scripts/e2e/sshd.Dockerfile" >&2

# The test and the worker it runs are static: the container only needs OpenSSH.
test_binary=$("$root/scripts/cargo.sh" test --test ssh --no-run --message-format=json |
  sed -n 's/.*"executable":"\(\/repo\/[^"]*\/ssh-[0-9a-f]*\)".*/\1/p')
[[ -n $test_binary ]] || { echo "the SSH test was not built" >&2; exit 1; }

# --init: as the first process of the container, the test could not be ended by its time limit.
docker run --rm --init --network none -v "$root:/repo:ro,z" "$image" sh /repo/scripts/e2e/ssh-inside.sh "$test_binary"
