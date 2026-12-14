---
"@mark1russell7/runner-dispatch": patch
---

The GitHub source accepts a list of runs with a status that ends before its count, and a count that changes between two pages. GitHub does not keep the count of such a list exact. Before this change, each such read failed the view, and no runner started in that pass. The new option `partial` of `createGitHubSource` gets a record of each partial read, with a counter. The lists of runners, jobs and repositories keep the exact check.
