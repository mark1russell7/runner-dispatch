---
"@mark1russell7/runner-dispatch": minor
---

Two or more dispatchers can serve the same repositories and sizes. The document `dispatch-settings/1` has two optional fields. With `peers`, the plan counts a free runner registration of another dispatcher as a machine that waits for a job. A registration with no connection counts only for the times `make` plus `register` after its first sight. The plan never removes such a registration, and it adopts no machine of a peer. With `after`, a job gets a machine only after it waited in the queue for this time. The report of a pass gives the two counts, and `noteReport` gives a record `peer-measure/1` at each change. A runner registration of a source has the optional field `labels`. Without the two fields, the plan is the same as before.

MINOR: the exported union `WaitReason` gets the member `after`. This breaks a consumer that switches over each member of the union, and before 1.0.0 a breaking change raises MINOR. To update, add a case for `after`.
