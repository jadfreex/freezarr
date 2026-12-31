#!/bin/sh
# Inside the container that ssh.sh starts, as root: an sshd with the library behind the limited
# key of docs, and the test, run as the user that owns the library.
set -eu
test_binary=$1
limited='restrict,command="/usr/local/bin/freezarr-worker agent --root /srv/media"'

adduser -D -s /bin/sh lib
# adduser leaves the account locked, and sshd refuses a locked one even with a key.
sed -i 's/^lib:!:/lib:*:/' /etc/shadow
ssh-keygen -q -A
ln -s /repo/worker/target/debug/freezarr-worker /usr/local/bin/freezarr-worker
mkdir -p /srv/media
chown lib:lib /srv/media

keys=/home/lib/.ssh
su lib -c "mkdir -m 700 $keys"
su lib -c "ssh-keygen -q -t ed25519 -N '' -f $keys/limited"
# A key with no limits, to see that what is refused to the other one works here.
su lib -c "ssh-keygen -q -t ed25519 -N '' -f $keys/control"
{
  printf '%s %s\n' "$limited" "$(cat $keys/limited.pub)"
  cat $keys/control.pub
} > $keys/authorized_keys
printf '127.0.0.1 %s\n' "$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" > $keys/known_hosts
chown lib:lib $keys/authorized_keys $keys/known_hosts
chmod 600 $keys/authorized_keys

# Alpine ships with forwarding off: then its refusal would say nothing about the key.
/usr/sbin/sshd -o ListenAddress=127.0.0.1 -o AllowTcpForwarding=yes -o PasswordAuthentication=no

# A key that let a shell through would leave the worker waiting for an answer for good.
exec su lib -c "FREEZARR_SSH_KEYS=$keys timeout 120 $test_binary --ignored --test-threads=1"
