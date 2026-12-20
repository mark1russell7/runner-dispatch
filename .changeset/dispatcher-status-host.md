---
"@runner-dispatch/dispatcher": minor
---

The dispatcher serves its status over HTTP. A program with the optional field `status` (`{ host, port }`) starts a read-only procedures host of `@procedures/peer` on the service. The host serves only `dispatcher.status` and `dispatcher.alarms`, under the base path `/api`. The default host is the loopback address, and the program refuses `0.0.0.0` and `::`. With no field `status`, the program starts no host, as before.

MINOR: the exported interfaces `Program` and `Prepared` get the field `status`. This breaks a consumer that makes such a record itself, and before 1.0.0 a breaking change raises MINOR. A document with no field `status` operates as before.
