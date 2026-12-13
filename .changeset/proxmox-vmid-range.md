---
"@mark1russell7/runner-dispatch": patch
---

The Proxmox provider has the new option `vmids`: a range of VMIDs that only its machines use. Each new machine gets a free VMID of the range, and the provider does not see or touch a VM outside the range.
