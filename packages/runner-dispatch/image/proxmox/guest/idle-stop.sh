#!/bin/sh
# Stops a machine that got no configuration before the timer runner-dispatch-idle.timer. Thus a machine with no
# dispatcher does not run on. The RD_ variables are for the tests.
dir=${RD_DIR:-/run/runner-dispatch}
if [ -e "$dir/started" ]; then
  exit 0
fi
echo "idle-stop: no configuration came, so the machine stops" >&2
exec ${RD_POWEROFF:-/usr/bin/systemctl poweroff}
