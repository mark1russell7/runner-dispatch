#!/bin/bash
# Starts the one job of this machine, then stops the machine. The path unit runner-dispatch.path starts the service
# runner-dispatch.service when the dispatcher writes the configuration through the guest agent.
# The RD_ variables are for the tests. The service gives none of them, so each one has its default.
set -uo pipefail

dir=${RD_DIR:-/run/runner-dispatch}
runner=${RD_RUNNER:-/opt/actions-runner}
hook=${RD_HOOK:-/opt/runner-dispatch/job-started.sh}
user=${RD_USER-runner}
poweroff=${RD_POWEROFF:-/usr/bin/systemctl poweroff}
pause=${RD_PAUSE:-0.5}

stop() {
  echo "start-runner: $1" >&2
  $poweroff
  exit 1
}

# A write of the guest agent can start the path unit before its last byte. Thus the script waits until the size of the
# file is the same in two reads.
config=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  first=$(stat -c %s "$dir/configuration" 2> /dev/null || echo 0)
  sleep "$pause"
  second=$(stat -c %s "$dir/configuration" 2> /dev/null || echo 0)
  if [ "$first" -gt 0 ] && [ "$first" = "$second" ]; then
    config=$(cat "$dir/configuration")
    break
  fi
done
# The configuration goes before the runner starts, so no step of the job can read it from the file.
rm -f "$dir/configuration"
touch "$dir/started"
[ -n "$config" ] || stop "the configuration is empty"
[ -r "$dir/check.json" ] || stop "the settings of the check are missing"

if [ -n "$user" ]; then
  runuser -u "$user" -- env "ACTIONS_RUNNER_HOOK_JOB_STARTED=$hook" "$runner/run.sh" --jitconfig "$config"
else
  ACTIONS_RUNNER_HOOK_JOB_STARTED=$hook "$runner/run.sh" --jitconfig "$config"
fi
code=$?
echo "start-runner: the runner program ended with code $code" >&2
$poweroff
exit "$code"
