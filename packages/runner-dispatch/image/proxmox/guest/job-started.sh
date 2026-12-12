#!/bin/sh
# The job-started script of the runner program (ACTIONS_RUNNER_HOOK_JOB_STARTED). It starts the check on the machine
# with the Node.js of the runner program. Each path is absolute. When a file is missing, the script fails, and the
# runner program fails the job before its first step.
exec /opt/actions-runner/externals/node24/bin/node \
  /opt/runner-dispatch/package/build/cli/job-started.js /run/runner-dispatch/check.json
