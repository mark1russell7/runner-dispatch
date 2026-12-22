---
"@mark1russell7/runner-dispatch": patch
---

A dispatcher can take a claim of each job before it makes a machine, with the new option `claim`. Thus two dispatchers of one repository do not start two machines for one job.
While the arbiter gives no answer, the dispatcher makes no machine. The new reasons of a wait are `claim` and `arbiter`.
`takeClaim` is the rule of an arbiter, and `claimSeconds` gives the term of a claim.
