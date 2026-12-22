---
"@mark1russell7/runner-dispatch": patch
---

`checkPrivileges` also examines the storage of the disks and the bridge of each template: `Datastore.AllocateSpace` and `SDN.Use`.
It reads them from the configuration of the template. The new function `templateNeeds` gives the needs of a configuration.
