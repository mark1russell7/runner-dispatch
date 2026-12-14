---
"@mark1russell7/runner-dispatch": patch
---

A busy runner ends its work only when each of its jobs is completed. GitHub can give the name of the runner to a job before the job starts. The plan gave the event `job.completed` for that job, and the dispatcher destroyed the machine while the job ran.
