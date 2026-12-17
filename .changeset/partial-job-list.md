---
"@mark1russell7/runner-dispatch": patch
---

The GitHub source accepts a list of the jobs of a run that has fewer or more items than its count, and a count that changes between two pages. The count of such a list changes while the run adds its jobs. Before this change, each such read failed the view, and no runner started in that pass. The view has each job that the source read, one time. The new option `partialJobs` of `createGitHubSource` gets a record of each such read, with a counter. The lists of runners and of repositories keep the exact check.

The run of such a list has the new optional field `partial`. The plan ends no machine from a partial list of jobs: the list can leave out a job that the runner does. The machine stays until a full list shows the end of its work. A timer, the stop switch, the trust rules and the provider can also end it. The report of a pass has the new optional field `partial` with these runs. A job that a partial list leaves out does not end its `job-measure/1` record.
