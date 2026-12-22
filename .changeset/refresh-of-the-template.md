---
"@mark1russell7/runner-dispatch": patch
---

The option `--refresh` of `runner-dispatch-build-template` and the function `refreshTemplate` build a new template next to the current one.
The new template becomes the current one only when each check of a clone passes. The new option `--pool` puts a template in a pool.
A size of the Proxmox provider can have a `secondTemplate`. The provider clones the template with the tag `runner-current`.
