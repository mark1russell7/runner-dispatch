---
"@mark1russell7/runner-dispatch": patch
---

A dispatcher can serve the runs of a first list before the other runs. The new optional setting `firstFile` is the path of a text file, and each line names a branch or a run of a repository. The dispatcher reads the file at each pass through the new option `firstList` of `createDispatcher`. The runs that no line names keep their order. A missing file gives the old order, and a bad line is counted and does not stop a pass. The report of a pass has the new fields `wanted` and `first`: the rank of each run, the bad lines and the count of the machines for the first runs. The run record has the new optional field `headBranch`.
