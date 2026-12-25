---
"@mark1russell7/runner-dispatch": patch
"@runner-dispatch/dispatcher": patch
---

The library tells which machines went away while they did a job, and why. GitHub ends such a job with no failed step and no log.

- `machineJobsOfPages` reads the jobs of a run from the pages of the API of GitHub, and `isLostJob` finds a job whose machine went away.
- `lostMachines` gives the probable cause of each loss: the memory, the power, the network or not known. `lostMachineText` gives the text for a report.
- The procedure `measures.lostMachines` gives the same answer in one typed call.

PATCH: before 1.0.0, a new feature that breaks nothing raises PATCH.
