---
"@mark1russell7/runner-dispatch": patch
"@runner-dispatch/dispatcher": patch
---

The Proxmox provider has the new option `macPrefix`. With it, each machine gets a fixed MAC address from its VMID before its start. The template asks DHCP with the MAC address as its client id. Thus a new machine with the VMID of an old machine gets the lease of the old machine. Before this change, each clone got a new MAC address and a new client id. Each machine then took a new lease, and the pool of the DHCP server became empty. The program of the dispatcher reads the field `proxmox.macPrefix`.
