---
"@mark1russell7/runner-dispatch": patch
---

Two or more dispatchers can serve the same repositories and sizes. The document `dispatch-settings/1` has two optional fields. With `peers`, the plan counts a free runner registration of another dispatcher as a machine that waits for a job, and it never removes that registration. With `after`, a job gets a machine only after it waited in the queue for this time. The report of a pass gives the two counts, and `noteReport` gives a record `peer-measure/1` at each change. A runner registration of a source has the optional field `labels`. Without the two fields, the plan is the same as before.
