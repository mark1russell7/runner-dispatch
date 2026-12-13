---
"@mark1russell7/runner-dispatch": patch
---

The check of a clone of the template has the new option `--clone <id>` (`clone` of `smokeTemplate`): the VMID of the clone. The check refuses a VMID that is not free. The default stays the next free VMID of Proxmox VE.
