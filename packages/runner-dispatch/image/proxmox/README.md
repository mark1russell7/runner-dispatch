# The template of a one-job machine on Proxmox VE

The script `build-template.sh` makes the template that the Proxmox provider clones for each job (refer to "The template" in the README of the package). Run it as root on a node of Proxmox VE 9:

```sh
./build-template.sh           # builds the template 9000, or stops when it exists
./build-template.sh --smoke   # starts one linked clone, runs the checks in it, and destroys it
```

The variables `VMID`, `NAME`, `STORAGE`, `SNIPPETS`, `BRIDGE`, `DISK_GB` and `WORK` change the defaults. For example, `VMID=9001 STORAGE=local-zfs ./build-template.sh`.

## What the build does

1. It downloads the Debian 13 cloud image of a fixed date, and examines its SHA-512.
2. It makes the VM with the guest agent, a disk of `DISK_GB` GB and a cloud-init file. The cloud-init file has each file of the folder `guest`.
3. At the first start, `guest/install.sh` runs in the VM:
   - It installs the libraries of the runner program, the usual tools of a job and the guest agent.
   - It downloads the runner program of a fixed version, and examines its SHA-256.
   - It downloads the package `@mark1russell7/runner-dispatch` of a fixed version from npm, and examines its SHA-512.
   - It installs the units of systemd and the network file of the clones. It stops cloud-init and ssh for the clones.
4. The build reads the result through the guest agent. Then it stops the VM, removes the cloud-init drive and makes the template.

A failure stops the build with its reason, and the VM stays for a read.

## The life of a clone

- At its start, the clone gets its address from DHCP and makes its own machine id.
- The provider writes `check.json`, then `configuration`, into `/run/runner-dispatch`. The folder is in memory.
- The path unit `runner-dispatch.path` then starts the program `build/cli/start-runner.js` of the package, with the Node.js of the runner program. The program reads the configuration and removes the file. Then it starts the runner program for one job as the user `runner`.
- Before the first step of the job, `job-started.sh` starts the check on the machine.
- After the job, the machine stops. It also stops after a failure of the program, and after 8 hours.
- A clone that gets no configuration in 30 minutes stops: the timer starts the program `build/cli/idle-stop.js`.

The programs of a machine are TypeScript in `src/machine.ts` and `src/cli`, with their tests. Only the two scripts of the build stay in the shell, because a bare Debian before the install and the node of Proxmox VE have no Node.js 22.18 or later.

## A new version

The lines `IMAGE_URL`, `RUNNER_VERSION` and `PACKAGE_VERSION` of `build-template.sh` each have their hash. A new runner program must pass the probes of the check on the machine first (R2 in `docs/ROADMAP.md`). The tests in `src/image.test.ts` examine the files of the image and the cloud-init file of the build. The tests in `src/machine.test.ts` start the programs of a machine with stand-ins.
