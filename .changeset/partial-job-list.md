---
"@mark1russell7/runner-dispatch": patch
---

The GitHub source accepts a list of the jobs of a run that has fewer or more items than its count, and a count that changes between two pages. The count of such a list changes while the run adds its jobs. Before this change, each such read failed the view, and no runner started in that pass. The view has each job that the source read, one time. The new option `partialJobs` of `createGitHubSource` gets a record of each such read, with a counter. The lists of runners and of repositories keep the exact check.
