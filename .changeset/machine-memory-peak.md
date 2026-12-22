---
"@mark1russell7/runner-dispatch": patch
---

The record `machine-measure/1` gets two optional fields: `guestPeakMb`, the highest memory in use in the guest, and `job`, the name of the job of the machine. The Proxmox provider reads `/proc/meminfo` of each operating machine through the guest agent at each list. The token needs the privilege `VM.GuestAgent.FileRead` on the pool for it, and `checkPrivileges` examines it. The option `memory: false` stops the reads.
`machineFacts` gives the peak of each complete machine in the optional list `peaks`.
