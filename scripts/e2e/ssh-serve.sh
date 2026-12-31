#!/bin/sh
# Inside the container of the library of `run.sh --packaged`, as root: an sshd whose only user,
# with the uid of whoever runs the test, has the limited key of docs/install.md.
set -eu
uid=$1
gid=$2
# Once: the same container is stopped and started again.
if ! id lib > /dev/null 2>&1; then
  group=$(awk -F: -v gid="$gid" '$3 == gid { print $1 }' /etc/group)
  [ -n "$group" ] || { addgroup -g "$gid" lib; group=lib; }
  adduser -D -s /bin/sh -u "$uid" -G "$group" lib
  # adduser leaves the account locked, and sshd refuses a locked one even with a key.
  sed -i 's/^lib:!:/lib:*:/' /etc/shadow
  mkdir -m 700 /home/lib/.ssh
  cp /keys/authorized_keys /home/lib/.ssh/
  chown -R lib /home/lib/.ssh
fi
exec /usr/sbin/sshd -D -e -h /keys/host_key -o PasswordAuthentication=no
