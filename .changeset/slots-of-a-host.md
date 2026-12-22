---
"@mark1russell7/runner-dispatch": patch
---

A dispatcher can follow a grant of slots from the host of the machines, with the new option `slots`.
It makes a machine only in a slot of the newest grant. While the host is silent, it keeps its slots and takes no more.
The status has the grant and the count of the machines, thus a host knows when a slot is free. The new reason of a wait is `slots`.
