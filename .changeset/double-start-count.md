---
"@mark1russell7/runner-dispatch": patch
---

The plan gives each new machine the id of a queued job of its run, in the order of the job ids. The new optional field `jobId` of `PlannedMake`, `MachineAsk` and `machine-measure/1` keeps this id. The new function `countDoubleStarts` joins the records `machine-measure/1` of two or more dispatchers. It gives the record `double-starts/1` with each job that got a machine from two dispatchers. The value 0 of its count is the correct value.

PATCH: before 1.0.0, a backward-compatible feature raises PATCH. Each new field is optional, and the other changes are new exports.
