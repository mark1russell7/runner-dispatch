---
"@mark1russell7/runner-dispatch": patch
---

Each request of a pass has an OpenTelemetry span: `runner_dispatch.machines`, `views`, `register`, `make`, `destroy`, `remove`, `claim` and `spares`. The span has the names of the semantic conventions for the machine, the run and the repository, and the status `ERROR` for a request that failed. No span has the one-job configuration. Without an OpenTelemetry SDK, nothing changes.

PATCH: before 1.0.0, a backward-compatible feature raises PATCH.
