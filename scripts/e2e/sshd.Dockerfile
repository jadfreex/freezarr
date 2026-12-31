FROM alpine:3.25
# `shadow`: the `useradd` and `usermod` of docs/install.md, for `run.sh --apps`.
RUN apk add --no-cache openssh shadow
