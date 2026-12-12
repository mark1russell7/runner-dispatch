---
"@mark1russell7/runner-dispatch": patch
---

The package has two more programs of a machine: `build/cli/start-runner.js` and `build/cli/idle-stop.js`. The first starts the one job of a machine and then stops the machine. The second stops a machine that got no configuration. They replace the shell scripts of the image, with tests for each case.
