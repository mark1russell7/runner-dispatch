---
"@mark1russell7/runner-dispatch": patch
---

The new program `runner-dispatch-build-template` makes the template of the one-job machines on a node of Proxmox VE, and checks one clone of it. The new entry `@mark1russell7/runner-dispatch/template` has the build as functions on a port. Each install step goes through the guest agent as a command with its arguments, with no shell.
