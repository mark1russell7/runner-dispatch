---
"@mark1russell7/runner-dispatch": patch
---

The new setting `spares` keeps started machines for the next jobs. A job that takes a spare waits for no clone and no boot.
The spares use only free slots. The Proxmox provider makes them with its new method `spares`.
The measures, their summary and the facts of the machines tell which machine came from a spare.
