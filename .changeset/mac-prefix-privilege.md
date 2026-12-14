---
"@mark1russell7/runner-dispatch": patch
---

The README names the privilege `VM.Config.Network` on the pool, which the option `macPrefix` needs. Without it, Proxmox VE refuses the change of `net0` with the status 403.
