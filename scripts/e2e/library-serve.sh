#!/bin/sh
# Inside the container of the library of `run.sh --apps`, as root: a machine on which to follow
# docs/install.md. It has the media folder and the group that owns it, with the gid of whoever
# runs the test, and the user of the apps, with their uid. The user `freezarr`, the binary and
# `authorized_keys` are for whoever installs.
set -eu
uid=$1
gid=$2
# Once: the same container may be stopped and started again.
if ! getent group media > /dev/null; then
  groupadd -o -g "$gid" media
  useradd -o -u "$uid" -g media -M apps
  # The host key where a server has it, which is where install.md looks for it.
  cp /keys/host_key /etc/ssh/ssh_host_ed25519_key
  cp /keys/host_key.pub /etc/ssh/ssh_host_ed25519_key.pub
fi
exec /usr/sbin/sshd -D -e -o PasswordAuthentication=no
