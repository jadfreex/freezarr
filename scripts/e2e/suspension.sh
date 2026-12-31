#!/bin/bash
# Whether systemd grants the sleep lock to a user service when its user has no local session.
# Run as the user of the service, without sudo:
#   scripts/e2e/suspension.sh without-rule|with-rule
# Then log out of the desktop within 10 minutes, wait one minute and log in again. Logging out
# ends everything open in that session. The result is the last line of the log.
set -u
label=${1:-}
case $label in without-rule | with-rule) ;; *) echo "usage: $0 without-rule|with-rule" >&2; exit 2 ;; esac
log=/var/tmp/freezarr-suspension-$label.log
unit=freezarr-suspension
me=$(id -un)
if [ "${2:-}" != wait ]; then
  if [ "$(loginctl show-user "$me" -p Linger --value)" != yes ]; then
    echo "first: loginctl enable-linger (and disable-linger when both runs are done)" >&2
    exit 1
  fi
  if systemctl --user --quiet is-active "$unit"; then
    echo "a run is already waiting for the logout" >&2
    exit 1
  fi
  rm -f "$log"
  systemd-run --user --collect --unit="$unit" bash "$(realpath "$0")" "$label" wait || exit 1
  echo "Log out within 10 minutes, wait 1 minute and log in again. Result: $log"
  exit 0
fi
exec > "$log" 2>&1
seat() { loginctl list-sessions --no-legend | awk -v u="$me" '$3 == u && $4 == "seat0"'; }
free=0
for _ in $(seq "${TRIES:-300}"); do
  if [ -z "$(seat)" ]; then free=$((free + 1)); else free=0; fi
  [ "$free" -ge 3 ] && break
  sleep 2
done
date
loginctl list-sessions
if [ "$free" -lt 3 ]; then
  echo "RESULT $label: NOT VALID, $me still has a session on seat0"
  exit 1
fi
systemd-inhibit --what=sleep --mode=block --who=freezarr --why=test sleep 10 &
sleep 3
line=$(systemd-inhibit --list --no-pager --no-legend | grep '^freezarr ')
wait $!
code=$?
after=$(seat)
echo "lock: ${line:-none}"
echo "exit status of systemd-inhibit: $code"
if [ -n "$after" ]; then
  echo "RESULT $label: NOT VALID, $me logged in again during the test"
elif [ -n "$line" ] && [ "$code" = 0 ]; then
  echo "RESULT $label: LOCK GRANTED"
else
  echo "RESULT $label: LOCK REFUSED"
fi
