---
"@mark1russell7/runner-dispatch": patch
---

The source of GitHub also reads the newest page of the runs of a repository, with no status, and keeps each open run of it. GitHub can leave a new run out of the list of its status for a long time. Before this change, the dispatcher then started no runner for the jobs of that run. The view of a repository costs one more request.
