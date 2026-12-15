---
"@mark1russell7/runner-dispatch": patch
"@runner-dispatch/dispatcher": patch
---

The record `machine-measure/1` gets two optional fields: `guestPeakMb`, the highest memory in use in the guest, and `job`, the name of the job of the machine. The Proxmox provider reads `/proc/meminfo` of each operating machine through the guest agent at each list. The token needs the privilege `VM.GuestAgent.FileRead` on the pool for it.
