---
"@mark1russell7/runner-dispatch": minor
"@runner-dispatch/dispatcher": minor
---

A queued run whose pull request is merged or closed gets no machine while other work waits. GitHub keeps such runs in the queue, and the oldest run got the first machine. These runs are now the last in the order. The dispatcher cancels no run and ends no machine because of this rule. A line of the first list lifts the rule.

- The GitHub source gives the new optional field `request` of a `SourceRun`, with the value `open` or `closed`. It reads the field from the answers that it has, thus it sends no other request.
- The plan has the new reason `leftover`. The queue of the status and the procedure `dispatcher.status` name each such run with this reason.
- The gauge `runner_dispatch.job.waiting` has the reason `leftover`. The span and the log record of a pass have the count `runner_dispatch.pass.leftover`, and the record has the ids of the runs.
- The fake world has the method `closeRequest`.

MINOR: the exported union `WaitReason` gets the member `leftover`. This breaks a consumer that switches over each member of the union, and before 1.0.0 a breaking change raises MINOR.
