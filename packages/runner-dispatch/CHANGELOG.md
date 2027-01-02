# Changes

## 0.5.2

### Patch Changes

- 33d7516: `compareRunners` takes the records of the one-job machines as an optional parameter. The field `starts` then compares the machines from a spare and the new clones apart with the runners that stay. The field `period` has the first and the last time of the pairs.
  
  PATCH before 1.0.0, because the parameter and the fields are additions.

## 0.5.1

### Patch Changes

- 2b2d402: The status of a dispatcher has the optional field `capacity`: the largest count of machines in its live settings. A host compares it with its own records. Thus it finds a change by hand.
  
  PATCH before 1.0.0, because the field is an addition.

## 0.5.0

### Minor Changes

- 2de114b: An account in the trust rules can have a list of events. An entry of `actors` is a name, or `{ name, events }`. An account with a list gets a machine only for these events. `rulesOfEvent` gives the rules of one event, and the dispatcher writes only these rules to a machine.
  
  MINOR before 1.0.0, because the type of `TrustRules.actors` changes: code that reads an entry as a text must read its name first.

## 0.4.1

### Patch Changes

- Release the files that the current dependencies build. The shipped files differed from npm at the same version, and no code of the package changed (a dependency or tool update).

## 0.4.0

### Minor Changes

- 311948d: A queued run whose pull request is merged or closed gets no machine while other work waits. GitHub keeps such runs in the queue, and the oldest run got the first machine. These runs are now the last in the order. The dispatcher cancels no run and ends no machine because of this rule. A line of the first list lifts the rule.
  
  - The GitHub source gives the new optional field `request` of a `SourceRun`, with the value `open` or `closed`. It reads the field from the answers that it has, thus it sends no other request.
  - The plan has the new reason `leftover`. The queue of the status and the procedure `dispatcher.status` name each such run with this reason.
  - The gauge `runner_dispatch.job.waiting` has the reason `leftover`. The span and the log record of a pass have the count `runner_dispatch.pass.leftover`, and the record has the ids of the runs.
  - The fake world has the method `closeRequest`.
  
  MINOR: the exported union `WaitReason` gets the member `leftover`. This breaks a consumer that switches over each member of the union, and before 1.0.0 a breaking change raises MINOR.

### Patch Changes

- 311948d: The library tells which machines went away while they did a job, and why. GitHub ends such a job with no failed step and no log.
  
  - `machineJobsOfPages` reads the jobs of a run from the pages of the API of GitHub, and `isLostJob` finds a job whose machine went away.
  - `lostMachines` gives the probable cause of each loss: the memory, the power, the network or not known. `lostMachineText` gives the text for a report.
  - The procedure `measures.lostMachines` gives the same answer in one typed call.
  
  PATCH: before 1.0.0, a new feature that breaks nothing raises PATCH.

## 0.3.4

### Patch Changes

- f7cbc3c: The build of the template has the option `--caches`: the packages of the lockfiles, the browsers of Playwright and the Docker images. It also sets an npm registry and a mirror of Docker Hub. `compareRunners` compares the one-job machines with runners that stay. PATCH: a new feature before 1.0.0.
- f7cbc3c: A dispatcher can hold a lease of its slots. The option `slots` gets the count of the machines, and the functions `openSlotLease`, `applyLeaseOrder`, `settleSlotLease`, `slotLeaseReport` and `slotLeaseGrant` are the rule of the messages with the host. PATCH: a new feature before 1.0.0.
- f7cbc3c: The record `machine-measure/1` has the optional field `hostPeakMb`: the highest memory of the machine on its host. The summary `measure-summary/1` has the memory peaks of each job in each size. PATCH: a new feature before 1.0.0.
- f7cbc3c: `checkPrivileges` passes a size with `secondTemplate` when the token can use one of the two templates. The new optional field `warnings` has the faults of the other one. Before, a service did not start during a refresh, or before the first one. PATCH: a repair, with a new optional field before 1.0.0.

## 0.3.3

### Patch Changes

- e9736fb: The package comes from a build with newer versions of the build tools. Its API does not change.

## 0.3.2

### Patch Changes

- ec85b08: A dispatcher can take a claim of each job before it makes a machine, with the new option `claim`. Thus two dispatchers of one repository do not start two machines for one job.
  While the arbiter gives no answer, the dispatcher makes no machine. The new reasons of a wait are `claim` and `arbiter`.
  `takeClaim` is the rule of an arbiter, and `claimSeconds` gives the term of a claim.
- ec85b08: The count of the double starts takes only machines that were there at one time.
  A dispatcher with the new option `wall` writes the wall time of its clock into each report and each record, as the field `epoch`.
  `countDoubleStarts` compares the lives of the machines on that wall clock. The new field `unproven` counts the jobs whose records have no `epoch`.
- ec85b08: The record `machine-measure/1` gets two optional fields: `guestPeakMb`, the highest memory in use in the guest, and `job`, the name of the job of the machine. The Proxmox provider reads `/proc/meminfo` of each operating machine through the guest agent at each list. The token needs the privilege `VM.GuestAgent.FileRead` on the pool for it, and `checkPrivileges` examines it. The option `memory: false` stops the reads.
  `machineFacts` gives the peak of each complete machine in the optional list `peaks`.
- ec85b08: The Proxmox provider gives the network traffic of each machine that operates, with no new request. The record `machine-measure/1` keeps the bytes that the machine got and sent, and `summarizeMeasures` gives their sum and quantiles.
  
  PATCH: before 1.0.0, a backward-compatible feature raises PATCH. Each new field of an input is optional.
- ec85b08: The job-started program writes its lines to its standard output, and not through the console. The text is the same.
- ec85b08: Each request of a pass has an OpenTelemetry span: `runner_dispatch.machines`, `views`, `register`, `make`, `destroy`, `remove`, `claim` and `spares`. The span has the names of the semantic conventions for the machine, the run and the repository, and the status `ERROR` for a request that failed. No span has the one-job configuration. Without an OpenTelemetry SDK, nothing changes.
  
  PATCH: before 1.0.0, a backward-compatible feature raises PATCH.
- ec85b08: `checkPrivileges` also examines the storage of the disks and the bridge of each template: `Datastore.AllocateSpace` and `SDN.Use`.
  It reads them from the configuration of the template. The new function `templateNeeds` gives the needs of a configuration.
- ec85b08: The option `--refresh` of `runner-dispatch-build-template` and the function `refreshTemplate` build a new template next to the current one.
  The new template becomes the current one only when each check of a clone passes. The new option `--pool` puts a template in a pool.
  A size of the Proxmox provider can have a `secondTemplate`. The provider clones the template with the tag `runner-current`.
- ec85b08: A dispatcher can follow a grant of slots from the host of the machines, with the new option `slots`.
  It makes a machine only in a slot of the newest grant. While the host is silent, it keeps its slots and takes no more.
  The status has the grant and the count of the machines, thus a host knows when a slot is free. The new reason of a wait is `slots`.
- ec85b08: The new setting `spares` keeps started machines for the next jobs. A job that takes a spare waits for no clone and no boot.
  The spares use only free slots. The Proxmox provider makes them with its new method `spares`.
  The measures, their summary and the facts of the machines tell which machine came from a spare.

## 0.3.1

### Patch Changes

- 599f2a9: The plan gives each new machine the id of a queued job of its run, in the order of the job ids. The new optional field `jobId` of `PlannedMake`, `MachineAsk` and `machine-measure/1` keeps this id. The new function `countDoubleStarts` joins the records `machine-measure/1` of two or more dispatchers. It gives the record `double-starts/1` with each job that got a machine from two dispatchers. The value 0 of its count is the correct value.
  
  PATCH: before 1.0.0, a backward-compatible feature raises PATCH. Each new field is optional, and the other changes are new exports.
- 126765b: The dispatcher gives an alarm when machines do not register, or when jobs wait with no completed job. The Proxmox provider reads the time to the first IPv4 address of each machine. `checkPrivileges` compares the privileges of a token with the options of the provider.
  
  PATCH: before 1.0.0, a backward-compatible feature raises PATCH. Each new field is optional, and each new function is an addition.

## 0.3.0

### Minor Changes

- 7d6e4be: A dispatcher gives its status. The method `status()` of a dispatcher gives the record `dispatch-status/1`: each runner machine with its state, its job and the trust rule of its run, and the queued jobs of the last pass that wait or are held, with the reason. The function `statusOf` makes the record from the memory and the last pass, and `admissionOf` gives the entries of the trust rules that admit a run. The status sends no request and changes nothing.
  
  MINOR: the exported interface `Dispatcher` gets the method `status()`. This breaks a consumer that implements the interface, and before 1.0.0 a breaking change raises MINOR. To update, add the method, for example with `statusOf`.

## 0.2.1

### Patch Changes

- ed9b3da: The template has the display and the fonts of the browser tests (`BROWSER_TEST_PACKAGES`). A job on a clone has no sudo, so `playwright install-deps chromium` finds each package that it needs.

## 0.2.0

### Minor Changes

- ac2aadc: Two or more dispatchers can serve the same repositories and sizes. The document `dispatch-settings/1` has two optional fields. With `peers`, the plan counts a free runner registration of another dispatcher as a machine that waits for a job. A registration with no connection counts only for the times `make` plus `register` after its first sight. The plan never removes such a registration, and it adopts no machine of a peer. With `after`, a job gets a machine only after it waited in the queue for this time. The report of a pass gives the two counts, and `noteReport` gives a record `peer-measure/1` at each change. A runner registration of a source has the optional field `labels`. Without the two fields, the plan is the same as before.
  
  MINOR: the exported union `WaitReason` gets the member `after`. This breaks a consumer that switches over each member of the union, and before 1.0.0 a breaking change raises MINOR. To update, add a case for `after`.

### Patch Changes

- 5b1c1f7: The GitHub source accepts a list of the jobs of a run that has fewer or more items than its count, and a count that changes between two pages. The count of such a list changes while the run adds its jobs. Before this change, each such read failed the view, and no runner started in that pass. The view has each job that the source read, one time. The new option `partialJobs` of `createGitHubSource` gets a record of each such read, with a counter. The lists of runners and of repositories keep the exact check.
  
  The run of such a list has the new optional field `partial`. The plan ends no machine from a partial list of jobs: the list can leave out a job that the runner does. The machine stays until a full list shows the end of its work. A timer, the stop switch, the trust rules and the provider can also end it. The report of a pass has the new optional field `partial` with these runs. A job that a partial list leaves out does not end its `job-measure/1` record.

## 0.1.13

### Patch Changes

- 0aabc0b: A dispatcher can serve the runs of a first list before the other runs. The new optional setting `firstFile` is the path of a text file, and each line names a branch or a run of a repository. The dispatcher reads the file at each pass through the new option `firstList` of `createDispatcher`. The runs that no line names keep their order. A missing file gives the old order, and a bad line is counted and does not stop a pass. The report of a pass has the new fields `wanted` and `first`: the rank of each run, the bad lines and the count of the machines for the first runs. The run record has the new optional field `headBranch`.

## 0.1.12

### Patch Changes

- 2cdf80c: The GitHub source accepts a list of runs with a status that ends before its count, and a count that changes between two pages. GitHub does not keep the count of such a list exact. Before this change, each such read failed the view, and no runner started in that pass. The new option `partial` of `createGitHubSource` gets a record of each partial read, with a counter. The lists of runners, jobs and repositories keep the exact check.

## 0.1.11

### Patch Changes

- 7480475: A busy runner ends its work only when each of its jobs is completed. GitHub can give the name of the runner to a job before the job starts. The plan gave the event `job.completed` for that job, and the dispatcher destroyed the machine while the job ran.
- d2c3598: The Proxmox provider has the new option `macPrefix`. With it, each machine gets a fixed MAC address from its VMID before its start. The template asks DHCP with the MAC address as its client id. Thus a new machine with the VMID of an old machine gets the lease of the old machine. Before this change, each clone got a new MAC address and a new client id. Each machine then took a new lease, and the pool of the DHCP server became empty.
- ee6a8fd: The README names the privilege `VM.Config.Network` on the pool, which the option `macPrefix` needs. Without it, Proxmox VE refuses the change of `net0` with the status 403.

## 0.1.10

### Patch Changes

- 32ecf23: The source of GitHub also reads the newest page of the runs of a repository, with no status, and keeps each open run of it. GitHub can leave a new run out of the list of its status for a long time. Before this change, the dispatcher then started no runner for the jobs of that run. The view of a repository costs one more request.

## 0.1.9

### Patch Changes

- 114c4ab: The template has a browser: the Chromium of Debian, with the fonts of Liberation. A link at `/opt/google/chrome/chrome` gives it to a job that asks Playwright for the channel `chrome`, as on the runner images of GitHub. The check of a clone starts the browser as the user of the runner program. The new exports `GUEST_BROWSER` and `CHROME_CHANNEL_PATH` give the two paths.

## 0.1.8

### Patch Changes

- f47ed88: The Proxmox provider has the new option `vmids`: a range of VMIDs that only its machines use. Each new machine gets a free VMID of the range, and the provider does not see or touch a VM outside the range.
- f47ed88: The check of a clone of the template has the new option `--clone <id>` (`clone` of `smokeTemplate`): the VMID of the clone. The check refuses a VMID that is not free. The default stays the next free VMID of Proxmox VE.

## 0.1.7

### Patch Changes

- 29b5e37: The new program `runner-dispatch-build-template` makes the template of the one-job machines on a node of Proxmox VE, and checks one clone of it. The new entry `@mark1russell7/runner-dispatch/template` has the build as functions on a port. Each install step goes through the guest agent as a command with its arguments, with no shell.

## 0.1.6

### Patch Changes

- d531921: The package has two more programs of a machine: `build/cli/start-runner.js` and `build/cli/idle-stop.js`. The first starts the one job of a machine and then stops the machine. The second stops a machine that got no configuration. They replace the shell scripts of the image, with tests for each case.

## 0.1.5

An automated dependency update changes the shipped files, so this PATCH ships them.

## 0.1.4

- The new entry `@mark1russell7/runner-dispatch/folder` has the folder provider. Each machine is one folder of a store, with the name of the machine.
- `createFolderProvider` writes the record of the machine, the settings of the check and then the configuration. A starter on the host starts the runner from the folder.
- `folderStatus` gives the status of a machine from the marks `started` and `exited` of the starter. A destroy of a runner that operates writes the mark `stop`.
- The port `FolderStore` is the store of the folders. The entry `testing` has `fakeFolders`, a store in memory.
- The dispatcher and the starter share no process. Thus the starter needs no token of the source.

## 0.1.3

- `summarizeMeasures` gives the summary `measure-summary/1` of the records of the machines and of the jobs.
- The summary of a span has the bounds of each quantile at the nearest rank. Each pair of bounds holds the true quantile.
- `summarizeSpans` gives the summary of one span. `SUMMARY_LEVELS` is the default levels: 0.5, 0.9 and 0.99.
- `isMachineMeasure`, `isJobMeasure` and `isMoment` examine a record that comes from a log or from JSON.
- The package depends on `@mark1russell7/rigor-statistics` for the quantiles.

## 0.1.2

- The root entry exports `isRepositoryName`. The entry `github` exports `isOrganizationName`.
- The probe of a credential of `@runner-dispatch/dispatcher` uses them to examine its settings.

## 0.1.1

- The port `JobSource` has the optional method `views`. It gives the views of the repositories of one pass, with one answer for each request.
- The dispatcher uses `views` when the source has it, and `view` for each repository when it does not.
- The GitHub source lists the runners of an organization one time for each pass. Each view of the organization then shows the same list.
- A pass for 40 repositories of an organization sends 201 requests `GET`, not 240.
