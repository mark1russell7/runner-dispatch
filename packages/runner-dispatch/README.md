# @mark1russell7/runner-dispatch

The records, the trust rules, the check on the machine and the life of a machine of one-job CI runners. It also has the passes of a dispatcher, the GitHub source and the Proxmox provider.

```sh
pnpm add @mark1russell7/runner-dispatch
```

A dispatcher gives a runner only to a job of a trusted run. This package has the data of that decision, and the function that decides. It also has the check that a machine does before the first step of a job. It has the life of a machine as a state machine. It has no network code. The GitHub source and the Proxmox provider send their requests through clients that the host gives.

## The records

| Record | What it is |
| --- | --- |
| `RunRecord` | The part of a workflow run that the policy reads: the repository, the id, the number of the try, the event, the head repository and the two actors. |
| `JobRecord` | One job of a run that waits for a runner, with the labels that it asks for. |
| `MachineRecord` | One machine that a provider makes for one job of a run. |

GitHub keeps each field of `RunRecord`. A fork cannot change them. A fork can write each label of a job, so the policy does not read a label.

## The policy

`decide(rules, run)` tells if a run is trusted. The rules are data:

```ts
import { decide, type TrustRules } from "@mark1russell7/runner-dispatch";

const rules: TrustRules = {
  repositories: ["octo/app"],
  events: ["push", "pull_request", "workflow_dispatch"],
  actors: ["octo-owner"],
};

const decision = decide(rules, {
  repository: "octo/app",
  runId: 12345678901,
  runAttempt: 1,
  event: "pull_request",
  headRepository: "stranger/app",
  actor: "stranger",
  triggeringActor: "stranger",
});
// decision.trusted is false. decision.refusals names the rules "head-repository", "actor" and "triggering-actor".
```

A run is trusted only when all of these are true:

1. The record is complete.
2. The repository is in `repositories`.
3. The event is in `events`.
4. The event is not `pull_request_target` or `workflow_run`. The policy refuses these two events, also when the rules list them.
5. The head repository is the repository. Thus the policy does not trust a run from a fork.
6. The actor of the run is in `actors`, and its entry permits the event.
7. The actor of this try of the run is in `actors`, and its entry permits the event.

The decision has each rule that refused the run, with one sentence for a log.

- The function compares the names of accounts and repositories without the case of ASCII letters, as GitHub does.
- A character that only looks like a letter is a different character.
- The function compares an event with its exact text.
- An empty list permits no run.
- The function does not throw. A record or rules with a bad shape give a run that is not trusted.

### The two refused events

A run of `pull_request_target` or `workflow_run` has the repository as its head repository. But a pull request from a fork can start it, and its workflow can read the code of the fork. Thus rule 5 does not stop it, and rule 4 does.

### The account that vouches

The rules trust an account, not a commit. When a trusted account pushes to a branch, the run has the code of that branch. The account vouches for it.

### An account for some events only

An entry of `actors` is a name, or a name with a list of events. A name permits each event of `events`. A name with a list permits only the events of its list. Use a list for the account of a bot:

```ts
const rules: TrustRules = {
  repositories: ["octo/app"],
  events: ["push", "pull_request"],
  actors: ["octo-owner", { name: "octo-bot[bot]", events: ["pull_request"] }],
};
```

Here a pull request of `octo-bot[bot]` gets a machine, and its push does not. Each event of the list must be in `events`.

`rulesOfEvent(rules, event)` gives the rules of one event, and its `actors` are names only. The dispatcher writes these rules into the settings of a machine. Thus an older check on a machine reads them too, and it permits no more than the policy.

## A document of trust rules

`parseTrustRules(value)` reads a document, for example from a JSON file:

```json
{
  "format": "trust-rules/1",
  "repositories": ["octo/app"],
  "events": ["push", "pull_request", "workflow_dispatch"],
  "actors": ["octo-owner"]
}
```

The function gives the rules, or the list of the problems. It reports an unknown field and a name with a bad shape. It also reports an entry that is in a list two times, and a refused event in `events`. For an account with a list of events, it reports an empty list and an event that is not in `events`.

## The run label

`runLabel({ runId, runAttempt })` gives the label `run-<id>-<try>` of the runner of one run. `parseRunLabel` reads only a label that `runLabel` gives.

- The dispatcher gives the label to the runner. The workflow names it in `runs-on`, so GitHub sends the jobs of that run to the runner.
- A fork can write the same label. Thus the label is not a proof.
- `sameRun(a, b)` compares the repository, the id and the try of two records. The check on the machine uses it to compare a job with its machine.

## The check on the machine

The dispatcher decides before it makes a machine. The machine decides again, before the first step of a job. The check on the machine does not use the decision of the dispatcher. Thus it stops a job that got the label of a trusted run.

`checkJob(settings, environment, event)` tells if a job can start on a machine. A job passes only when all of these are true:

1. The policy trusts the run of the job, with the record that the machine reads.
2. The event file of the job is an object, and it names the repository of the job.
3. The run of the job is the run that the machine serves.

`readJobRun(environment, event)` reads the record of the run on the machine:

| Field | Source |
| --- | --- |
| `repository` | The variable `GITHUB_REPOSITORY` |
| `runId` | The variable `GITHUB_RUN_ID` |
| `runAttempt` | The variable `GITHUB_RUN_ATTEMPT` |
| `event` | The variable `GITHUB_EVENT_NAME` |
| `actor` | The variable `GITHUB_ACTOR` |
| `triggeringActor` | The variable `GITHUB_TRIGGERING_ACTOR` |
| `headRepository` | The event file of the job |

- For a pull request, the head repository is `pull_request.head.repo.full_name` of the event file.
- An event file with the key `pull_request` is a pull request. An event with a name that starts with `pull_request` is a pull request too.
- A pull request from a fork that no longer exists has no head repository. The check refuses it.
- For each other event, the head repository is `repository.full_name` of the event file.
- An id is a text of decimal digits with no zero at the start. Each other text gives 0, and the policy refuses the record.
- The check does not expand a value. The author of a workflow writes some of the values.
- The functions do not throw. A value with a bad shape gives a job that does not pass.

### The settings of a machine

The dispatcher writes one document of settings for each machine. `parseCheckSettings(value)` reads it:

```json
{
  "format": "machine-check/1",
  "rules": {
    "format": "trust-rules/1",
    "repositories": ["octo/app"],
    "events": ["push", "pull_request", "workflow_dispatch"],
    "actors": ["octo-owner"]
  },
  "run": { "repository": "octo/app", "runId": 12345678901, "runAttempt": 1 }
}
```

The function gives the settings, or the list of the problems. The dispatcher uses it before it sends a document to a machine.

### The job-started program

The runner program starts one script before the first step of each job. The variable `ACTIONS_RUNNER_HOOK_JOB_STARTED` of the runner program names that script. On a machine of the dispatcher, the script starts the program `src/cli/job-started.ts` with one argument:

```sh
#!/bin/sh
exec /opt/actions-runner/externals/node24/bin/node \
  /opt/runner-dispatch/packages/runner-dispatch/src/cli/job-started.ts /etc/runner-dispatch/check.json
```

The argument is the path of the settings file. The program reads the event file from the path in `GITHUB_EVENT_PATH`.

The package on npm has the built program `build/cli/job-started.js`, and its command is `runner-dispatch-job-started`. An image can install the package in `/opt/runner-dispatch` with npm. Then the script starts `/opt/runner-dispatch/node_modules/@mark1russell7/runner-dispatch/build/cli/job-started.js`. The built program imports no package, as the source.

- The runner program has its own Node.js in its folder `externals`. Thus the machine needs no second Node.js for the check.
- Each path of the script is absolute. Thus `PATH` does not select the Node.js or the program.
- When a file of the script is absent, the script fails, and the runner program fails the job.

| Exit code | Meaning |
| --- | --- |
| 0 | The job passed the check, and it starts. |
| 1 | The check refused the job. The log has one line for each reason. |
| 2 | The check cannot use its settings: no argument, a file that it cannot read, or a document that is not valid. |

- The runner program fails the job for each code that is not 0. Thus the check fails closed.
- The program takes the path of the settings only from its argument. No variable changes it.
- The author of a job can read the log of the job. Thus the lines do not show the trust rules.
- Each line starts with fixed words. A value from outside is in quotation marks, with an escape for each character that is not printable ASCII.
- The program needs only Node.js 24 or later and the source files of this package. It imports no package, and a test holds this.
- `jobStarted(args, environment, read)` is the program without its input and output.

### The measured sequence of the runner program

The documentation of GitHub does not state when the job-started script starts, or which variables it gets. A probe measured these facts for the runner program 2.338.2 on Linux:

- The script is the second step of a job. It comes before each image pull, each container and each step of the job.
- When the script fails, the runner program skips them and fails the job.
- The key `env` of a workflow or of a job gives no variable to the script. Thus a job cannot change the input of the check.
- A job cannot change which script the runner program starts.
- The script gets the environment of the runner program. It gets no token of the job.

Then two probes started this program as the script, on the same runner program. The program was that of the commit `648bb37`:

| Settings of the machine | Result |
| --- | --- |
| The run of the job, with rules that trust it | The program gave the code 0 in 114 ms. Each step of the job started. |
| A different run, with rules that do not list the event of the job | The program gave the code 1 in 123 ms, with one line for each of the two rules. The job failed in its second step, and no step started. |

- The runner program 2.338.2 has Node.js 24.22.1 in its folder `externals/node24`. This Node.js started the TypeScript file with no flag and no package.
- The lines of the program are in the log of the job, in the step "Set up runner".
- The two times are those of a GitHub-hosted machine.

No probe measured the runner program on Windows or on macOS. A new version of the runner program can change the sequence, or the folder of its Node.js. Thus these probes must pass for each new version of the runner program, and for each change of this program.

## The life of a machine

The dispatcher makes one machine for each job, and it destroys the machine after the job. `MACHINE_LIFECYCLE` is the life of one machine, as data. It is a document in the format `mark1russell7.machine/1` of [`@mark1russell7/algebra`](https://www.npmjs.com/package/@mark1russell7/algebra). The document is the specification: the functions of this package read it, and the dispatcher follows it.

```mermaid
stateDiagram-v2
  [*] --> asked
  asked --> made
  made --> registered
  registered --> busy
  asked --> done
  made --> done
  registered --> done
  busy --> done
  done --> done
  made --> destroyed
  registered --> destroyed
  busy --> destroyed
  done --> destroyed
  destroyed --> [*]
```

| State | Meaning |
| --- | --- |
| `asked` | The dispatcher asked the provider for the machine. |
| `made` | The machine operates, and its runner is not connected to GitHub. |
| `registered` | The runner of the machine is connected to GitHub, and it has no job. |
| `busy` | The runner does its one job. |
| `done` | The machine has no more work, and the dispatcher asks the provider to destroy it. |
| `destroyed` | The provider tells that the machine is not there. |

### The transitions

| Transition | From | Event | To | Request |
| --- | --- | --- | --- | --- |
| `made` | `asked` | `provider.made` | `made` | |
| `registered` | `made` | `runner.registered` | `registered` | |
| `started` | `registered` | `job.started` | `busy` | |
| `completed` | `busy` | `job.completed` | `done` | `provider.destroy` |
| `failed` | `asked`, `made`, `registered`, `busy` | `provider.failed` | `done` | `provider.destroy` |
| `no-job` | `asked`, `made`, `registered` | `job.none` | `done` | `provider.destroy` |
| `stopped` | `asked`, `made`, `registered`, `busy` | `stop` | `done` | `provider.destroy` |
| `make-late` | `asked` | `timer.make` | `done` | `provider.destroy` |
| `register-late` | `made` | `timer.register` | `done` | `provider.destroy` |
| `idle-late` | `registered` | `timer.idle` | `done` | `provider.destroy` |
| `job-late` | `busy` | `timer.job` | `done` | `provider.destroy` |
| `destroy-again` | `done` | `timer.destroy` | `done` | `provider.destroy` |
| `lost` | `made`, `registered`, `busy` | `provider.destroyed` | `destroyed` | |
| `destroyed` | `done` | `provider.destroyed` | `destroyed` | |

- `provider.made`, `provider.failed` and `provider.destroyed` are reports of the provider.
- `runner.registered`, `job.started`, `job.completed` and `job.none` are reports of GitHub.
- `job.none` tells that the run has no job for this runner: each job ended, another runner has it, or the runner has no registration.
- `stop` is the stop switch of the dispatcher.
- The dispatcher asks the provider to destroy the machine at each transition into `done`.
- A state ignores each event that is not in its rows.
- No transition goes back, and only `destroyed` is final. Thus a life ends only in `destroyed`.
- A machine goes to `destroyed` only when the provider tells that the machine is not there.

### The timers

Each state that is not final has one timer. The timer starts at the entry to the state, and each other event that leaves the state cancels it.

| State | Timer | Wait | Event |
| --- | --- | --- | --- |
| `asked` | `make` | `make` | `timer.make` |
| `made` | `register` | `register` | `timer.register` |
| `registered` | `idle` | `idle` | `timer.idle` |
| `busy` | `job` | `job` | `timer.job` |
| `done` | `destroy` | `min(retry * pow(2, min(fired, 32)), retry_max)` | `timer.destroy` |

- Before `done`, the firing of a timer sends the machine to `done`. Thus no machine stays in a working state.
- In `done`, each firing asks the provider again. Each wait is two times the wait before it, to the longest wait.
- The waits of `done` have no end. Thus the dispatcher does not forget a machine when the provider fails.
- The dispatcher sees a firing at the first pass of its loop after the wait. Thus each timer can fire one pass late.

### The times of a machine

`parseMachineTimes(value)` reads a document of the times, for example from a JSON file. Each time is in seconds:

```json
{
  "format": "machine-times/1",
  "make": 300,
  "register": 120,
  "idle": 180,
  "job": 21600,
  "retry": 5,
  "retryMax": 300,
  "pass": 10
}
```

| Field | Meaning |
| --- | --- |
| `make` | The longest time for the provider to make a machine. |
| `register` | The longest time for the runner of a machine to connect to GitHub. |
| `idle` | The longest time that a connected runner waits for its job. |
| `job` | The longest time of a job. |
| `retry` | The first wait before the dispatcher asks the provider again to destroy a machine. |
| `retryMax` | The longest wait before the dispatcher asks again. It is not less than `retry`. |
| `pass` | The longest time between two passes of the loop of the dispatcher. |

- The function gives the times, or the list of the problems.
- Each time is a number above 0 and not above 31 536 000, which is 365 days. Thus each timer has an end.
- The document has no default. The numbers of this example are not a recommendation: measure the times of your provider.

### The functions

```ts
import { advance, due, longestLife, parseMachineTimes, startLife, waitOf } from "@mark1russell7/runner-dispatch";

const parsed = parseMachineTimes(document); // The document of the example above.
if (!parsed.ok) throw new Error(parsed.problems.join(" "));
const times = parsed.times;

// The dispatcher asks the provider for a machine at the time 0. Each time of a life is in milliseconds.
let life = startLife(0);
life = advance(life, "provider.made", 40_000)?.life ?? life;
// life is { state: "made", at: 40_000, fired: 0 }.

// At each pass of its loop, the dispatcher asks if the timer of the state fires.
const event = due(life, 170_000, times);
// event is "timer.register": the machine is in "made" for 130 s, and the time register is 120 s.
const step = event === null ? null : advance(life, event, 170_000);
// step.transition is "register-late", step.life.state is "done", and step.actions is ["provider.destroy"].

waitOf("done", times, 3);
// { timer: "destroy", fires: "timer.destroy", low: 40_000, high: 50_000 }: the fourth wait of the state done.

longestLife(times);
// { withJob: 22_240_000, withoutJob: 630_000 }
```

| Function | What it gives |
| --- | --- |
| `startLife(at)` | The life of a new machine, in the state `asked`. |
| `advance(life, event, at)` | The transition of the document, with the life after it and its requests. It gives `null` when the state ignores the event. |
| `waitOf(state, times, fired)` | The wait of the timer of a state: the time of the wait, and that time plus one pass. |
| `due(life, now, times)` | The event of the timer of the state when its wait ended, or `null`. |
| `longestLife(times)` | The longest times from the request for a machine to the end of its work. |

- A life is a value: `advance` gives a new life, and it does not change its input.
- The clock of a life does not go back. A service uses a monotonic clock for it.
- `@mark1russell7/algebra` calculates each wait from the document, with exact arithmetic.
- `waitOf`, `due` and `longestLife` throw a `RangeError` for times that `parseMachineTimes` refuses.
- These functions give no loop and no clock. `createDispatcher` takes a clock, and the dispatcher service has the loop.

### The longest life

The work of a machine ends at its entry to `done`. `longestLife(times)` gives the longest time from the request to that entry:

| Machine | Longest time |
| --- | --- |
| A machine that gets a job | `make + register + idle + job + 4 * pass` |
| A machine that gets no job | `make + register + idle + 3 * pass` |

The function does not have these formulas. It finds the longest path of the document, with each timer one pass late. Thus a change of the document changes the result.

### A recorded life

The function `replay` of the entry `@mark1russell7/algebra/replay` examines a recorded life against the document. A record has one line for each transition: the state before, the event, the state after and the time. The function reports each line that the document does not permit.

## The dispatcher

A dispatcher joins a source of jobs, the policy and a provider of machines. Its work is a sequence of passes. One pass reads the facts, makes a plan and sends the requests of the plan.

### The settings of a dispatcher

The settings are a JSON document with the format `dispatch-settings/1`. `parseDispatchSettings` reads the document, and `settingsProblems` gives each problem as one sentence. The document has no default.

```json
{
  "format": "dispatch-settings/1",
  "prefix": "rd",
  "capacity": 3,
  "sizes": ["small", "large"],
  "standard": "small"
}
```

| Field | Value |
| --- | --- |
| `prefix` | The first part of each machine name: a small letter, then 15 small letters or digits at most. |
| `capacity` | The largest count of machines at one time, from 1 to 1000. |
| `sizes` | The size classes of the provider. A name starts with a small letter, and it is not a run label. |
| `standard` | The size of a job that names no size. It is one of the sizes. |
| `firstFile` | Optional. The path of a text file with the runs that go first. Refer to [the first list](#the-first-list). |
| `peers` | Optional. The prefixes of the other dispatchers of the same repositories. Refer to [the other dispatchers](#the-other-dispatchers). |
| `after` | Optional. A whole number of seconds from 0. A job gets a machine only after it waited for this time. |
| `spares` | Optional. The count of the spares of each size, for example `{ "small": 1 }`. Refer to [the spares](#the-spares). |

- `machineName(prefix, run, suffix)` gives the name `<prefix>-<id of the run>-<try>-<suffix>`. The suffix is 8 digits of base 16.
- The runner of a machine has the name of the machine. `parseMachineName` reads only a name that `machineName` gives for the prefix.
- Give a different prefix to each dispatcher of one repository or of one provider.
- `runnerLabels(label, size)` gives the labels of a runner: the run label and the size.
- `sizeOfLabels` gives the size that a job asks for. A job names the run label, and one size at most.
- A job with a different label gets no machine. The report of the pass tells it with the reason `label`.

### The two ports

A host gives the dispatcher two ports. `JobSource` is the source of the jobs, for example GitHub. `MachineProvider` is the provider of the machines, for example a hypervisor.

| Method | Work |
| --- | --- |
| `source.view(repository, runs, signal)` | It gives the runs of a repository that are not completed, and the runner registrations of its scope. |
| `source.views(requests, signal)` | This method is optional. It gives the views of the repositories of one pass, with one answer for each request. A source can share one list of the registrations of a scope between the views. |
| `source.register(request, signal)` | It makes a runner registration for one job. It gives the id and the one-job configuration. |
| `source.remove(repository, runnerId, signal)` | It removes a registration. It succeeds when the registration is not there. |
| `provider.make(request, signal)` | It asks for a machine. It ends when the provider accepts the request, before the machine operates. |
| `provider.machines(signal)` | It gives each machine of the dispatcher, with its record and its status. |
| `provider.destroy(name, signal)` | It asks the provider to destroy a machine. It succeeds when the machine is not there. |

- A method throws when it cannot give a complete answer. The dispatcher then has no fact, and it does not decide from a part of a list.
- A view can miss a run that the dispatcher does not name, for one pass. It shows each named run that is not completed.
- A view has each registration of the dispatcher. A machine with no job whose runner is not in the view goes to `done`.
- A run of a view has the field `partial` when its list of jobs can miss a job. The dispatcher ends no machine from such a list.
- A view can name its `scope`, for example an organization. Two views with the same scope show the same registrations. A view with no scope has the registrations of its repository.
- The provider keeps the record of each machine. A dispatcher that starts again reads the run of a machine from it.
- A port reads its signal. The dispatcher cannot stop a request that does not read the signal.
- A port limits the rate of its own requests. The dispatcher sends the requests of one pass together.
- The one-job configuration is a credential for one use. The dispatcher gives it only to the provider.

### The plan

`plan(state, seen, config)` is the decision of one pass. It reads the memory and the facts of the pass, and it has no effect.

- The memory has the life of each machine, and the count of failed machines of each run. `EMPTY_STATE` is the memory of a new dispatcher.
- The facts are the time, the stop switch, the view of each served repository and the machines of the provider.
- A fact that the pass did not read is `null`. It gives no event, and no machine starts from it.
- The plan adopts each machine of the provider that the memory does not have.
- Each life gets the events that the facts show, in the sequence of the document `MACHINE_LIFECYCLE`.
- A machine goes to `done` when it stopped, the stop switch is on, the policy does not trust its run, or its timer fires.
- The plan asks for one machine for each queued job of a trusted run, less the machines of the run that wait for a job.
- A run with more machines than queued jobs loses the machines with no connected runner, the newest first.
- A run with a partial list of jobs gives no `job.completed` and no `job.none`. GitHub can name one runner on two jobs, and a short list can show only the completed job.
- Such a machine stays until a full list shows the end of its work. A timer, the stop switch, the trust rules and the provider can also end it.
- The plan removes each registration of the dispatcher that has no job and no machine that works.
- The plan removes a registration of a scope one time, also when each view of the scope shows it.
- In a named scope, the plan keeps the registration of a machine whose repository has no view in the pass. The life of the machine decides at a later pass.
- The runs get machines in turn, the oldest run first, to the capacity. The runs of [the first list](#the-first-list) go before them.
- The runs of [a closed pull request](#the-runs-of-a-closed-pull-request) go after them.
- The list `wanted` has each trusted run that wants a machine, in the order of the plan. It gives the rank, the count of machines and the line of the first list.

A queued job that gets no machine in a pass is in the list `waits`, with one of these reasons:

| Reason | Cause |
| --- | --- |
| `trust` | The policy does not trust the run. The text has each refusal. |
| `label` | The job names a label that is not the run label or a size of the settings. |
| `stop` | The stop switch is on, or the dispatcher cannot read it. |
| `provider` | The provider gave no list of its machines. |
| `backoff` | A machine of the run failed before a job, and the wait before the next request did not end. |
| `capacity` | The dispatcher has its largest count of machines. |
| `slots` | The dispatcher has a machine in each slot that the host grants, or it has no grant. |
| `after` | The job did not wait for the time `after` of the settings. |
| `claim` | A different dispatcher has the claim of the job. |
| `arbiter` | The arbiter of the claims gave no answer. |
| `leftover` | The pull request of the run is merged or closed, and other work waits. |

### The other dispatchers

Two or more dispatchers can serve the same repositories and the same sizes, for example one on each host. The fields `peers` and `after` decrease the count of second machines for one job. They do not prevent each one:

- `peers` is a list of the prefixes of the other dispatchers. A prefix in the list is valid, and it is not the prefix of the settings.
- The plan reads each runner registration of the view with such a prefix. A registration with no job counts as one machine of its run that waits for a job.
- The labels of the registration give its size. A registration with no labels counts for the first size that wants a machine.
- A registration of a size that is not in the settings does not count. A busy registration does not count.
- A registration with no connection counts only for a limited time: the times `make` plus `register` after the first pass that saw it. Thus a peer that registers a runner and then dies does not hold the job.
- The plan removes no registration of a peer. It also ends no machine of its own because of a registration of a peer.
- The plan adopts no machine of the provider with a prefix of a peer. Such a machine is not in the count of the capacity.
- With `after`, the memory keeps the time of the first pass that saw each queued job. A job that is not in the queue leaves the memory.
- The dispatcher names the run of each such job in its request to the source. Thus a partial list of runs does not start the time again.
- A job that a partial list of jobs leaves out stays in the memory with its time.
- A job gets a machine when the memory has it for `after` seconds. A dispatcher that starts again has an empty memory, thus each time starts again.

Thus a dispatcher with no `after` takes each job at once while it has capacity. A peer with `after` takes the jobs that wait, and it takes each job when the first dispatcher is down.

With `peers` or `after`, the report of a pass has the record `peers`:

| Field | Value |
| --- | --- |
| `covered` | The count of the queued jobs that a registration of a peer covers. |
| `after` | The count of the jobs that wait for the time `after`. |

These are the limits:

- Two dispatchers can make a machine for one job. Each pass reads the registrations before the other pass makes one.
- This occurs when neither dispatcher has `after`. It also occurs at capacity: the first dispatcher gets room again at the time when `after` ends for the job.
- One of the two runners takes the job. The extra machine ends by the event `job.none` before its runner connects, or by the timer `idle` after that.
- Make `after` longer than the longest time between two passes of the first dispatcher. Else the two dispatchers can make a machine for the same job.
- A peer that dies after it registers a runner delays the job for the times `make` plus `register`. These are the times of this dispatcher, so give each dispatcher the same times.
- A runner of a peer that connects after these times is too late: its job can have a second machine.
- Give each dispatcher the same names of the sizes and the same size `standard`.

### The first list

By default, the oldest run gets the first free machine. With the setting `firstFile`, a text file names the runs that go before the other runs:

```text
# The fix of the build goes first.
octo/app branch:fix/build
octo/site run:123456789
```

| Line | Runs |
| --- | --- |
| `owner/repo branch:<name>` | Each run of the repository whose head branch has this name. |
| `owner/repo run:<id>` | The run with this id. |
| An empty line, or a line that starts with `#` | None. The dispatcher skips the line. |

- The dispatcher reads the file at each pass. Thus a change of the file applies at the next pass, with no new start.
- The runs of the first line get all their machines before the runs of the second line. The runs that no line names are the last.
- The runs of one line get machines in turn, the oldest run first. The runs that no line names keep their old order.
- A run that two lines name has the place of the first of the two lines.
- A missing file or an empty file gives the old order.
- The dispatcher skips a bad line and counts it. A bad line does not stop a pass. A comment after the name of a branch makes the line bad.
- A file that the dispatcher cannot read gives the old order too. The report of the pass has the text of the error.
- The case of a repository name has no effect. The case of a branch name has an effect.

The list changes only the order. These rules do not change:

- The list gives no trust. A run from a fork with the name of a branch of the list gets no machine.
- The dispatcher destroys no machine of a different run for a run of the list. The run waits for the next free place.
- A run of the list that waits after a failed machine does not hold its place. The next run gets the machine.

The order is strict. While the runs of the list want each free machine, the other runs wait. Thus keep the list short, and remove a line when its work is done.

The package does not read the file. Give `createDispatcher` the function `firstList(path, signal)`. It gives the text of the file, or `null` when the file is not there. `parseFirstList` reads a text with no effect, and it gives the good lines and the count of the bad lines.

The report of a pass has the list `wanted` of the plan. With the setting `firstFile`, it also has the record `first`:

| Field | Value |
| --- | --- |
| `runs` | The count of the runs of the list that want a machine in this pass. |
| `made` | The count of the machines that this pass made for the runs of the list. |
| `total` | The count of these machines from the start of the dispatcher. |
| `bad` | The count of the bad lines of the file. |
| `error` | The text of the error of the read, or `null`. |

### The runs of a closed pull request

GitHub does not cancel the queued runs of a pull request after its merge. These runs are old, thus they were the first in the order. New work then waited for results that no person reads.

- A run whose pull request is merged or closed is the last in the order, after the runs that no line names.
- Such a run gets no machine while a different run has a job that waits.
- The job waits for the capacity, for a slot, for the time `after` or for a new try.
- Its jobs are then in the list `waits` with the reason `leftover`. The queue of [the status](#the-status) names each such run with the text of the reason.
- A job that the trust rules or the labels refuse does not hold such a run back. A job that a different dispatcher serves does not hold it back.
- When no other work waits, the run gets its machines. The dispatcher cancels no run, and it ends no machine because of this rule.
- A line of [the first list](#the-first-list) that names the run lifts the rule.
- A workflow that starts when a pull request closes has the same state. Give it a line, or let it start from a push.

The GitHub source gives the state in the field `request` of a run, with no other request and no other permission:

| Value | Meaning |
| --- | --- |
| `open` | The answer for the run names an open pull request of its branch. |
| `closed` | The answer names no open pull request. The request is merged or closed. |
| No field | The run is from a different event or from a fork, or the source does not know the state. |

A credential that cannot see the pull requests gets an empty list for each run. Thus the source uses the value `closed` only after it saw one open request in the repository. This memory is only in the process.

### The slots of a host

The setting `capacity` is a constant. With the function `slots(signal, used)` in the options, the host of the machines also gives a limit: the count of the slots in its grant. A slot is the place of one machine.

- A grant has an `epoch`, a sequence number `seq` and the count `slots`. The dispatcher follows the grant with the highest epoch, then the highest sequence number.
- The dispatcher makes a machine only when it has fewer machines than slots. The capacity stays a limit too.
- When a new grant has fewer slots, each machine goes on to the end of its work. No new machine starts in a slot that the dispatcher gave back.
- When the function throws, the dispatcher keeps the grant that it has. It uses its slots and takes no more. The pass does not fail.
- A dispatcher that starts has no grant. It adopts its machines, and it makes no machine before its first grant.
- A job with no slot waits with the reason `slots`.

The field `slots` of the status is the answer of the dispatcher to its host. It has the grant of the last pass that ended, and the count `used` of the machines.
A host that lowers a grant waits for two facts in the status. The first is the number of the new grant. The second is a count `used` that fits it. Then no machine is in the slots that came back.

`parseSlotGrant` reads the document `slot-grant/1`, and `compareGrant` compares two grants. They have no effect.

#### The lease of the slots

The argument `used` is the count of the machines and the spares at this time. It is `null` when the dispatcher does not know this count.
With it, the function can report to the host and get the order of the host in the answer. The functions of a lease are the rule of these messages, and they have no effect:

| Function | Result |
| --- | --- |
| `openSlotLease(box, attach, heldMb)` | A new life of the lease. Its limit is the memory that the machines have at this time. |
| `applyLeaseOrder(lease, order, heldMb)` | The lease after an order. An old order, or an order for a different life, gives the same lease. |
| `settleSlotLease(lease, heldMb)` | The lease after some machines ended. Its limit goes down to the target of the last order, but not below the memory of the machines. |
| `slotLeaseReport(lease, heldMb)` | The report to the host, with the number of the last order. |
| `slotLeaseGrant(lease, slotMb)` | The grant for the dispatcher: the count of the slots in the target. |

- A smaller order stops new machines at once. The host gets the memory back only when the report has the number of this order and a smaller limit.
- Save the lease before you send its report. A dispatcher that starts again in a silence then knows the order that it told the host.
- When the state is lost, open a new life. The host then counts the full memory until the first report of this life.

### The spares

A machine needs time for its clone and its boot, and the job waits for them. A spare is a machine that started before its job. The setting `spares` gives the count of the spares of each size.

- A new job takes the oldest spare of its size. The provider gives the spare the name, the record and the files of the machine. Thus the job waits for no clone and no boot.
- A spare does one job, as each machine does. The next pass starts a new spare.
- A spare has no registration and no secret before its job.
- The jobs come first. The spares get only the slots that are free after them, in the capacity and in the grant of the host.
- When a job takes the last slot, a spare of a different size stops in the same pass. For some seconds, the host then has the two machines.
- With the stop switch on, each spare stops.
- The spares count as used slots in the field `slots` of the status.
- The field `spares` of the report has the counts `wanted`, `ready` and `total`, and the machines that came from a spare.

The provider must have the method `spares`. The [Proxmox provider](#the-spares-of-the-proxmox-provider) has it, and the folder provider does not.
A record `machine-measure/1` has `spare: true` for a machine from a spare. The field `starts` of the summary then compares the start times of the two kinds.

### The claims of the jobs

Two dispatchers can see one queued job at the same time, and each starts a machine for it. The function `claim(request, signal)` in the options stops this.
It asks one arbiter for the job before the registration and the machine.

- The arbiter gives a job id to the first dispatcher that asks. Each other dispatcher gets a refusal until the end of the term.
- The dispatcher that has the claim can ask again. Thus an answer that a cut link lost does no damage.
- `claimSeconds(times)` gives the term. It is longer than two lives of a machine with no job. After a dispatcher stops for ever, a different dispatcher gets the job at the end of the term.
- A refused job waits with the reason `claim`. The dispatcher does not ask for it again in the term, and it gives its places to the other jobs.
- When the arbiter gives no answer, the dispatcher makes no machine. The job waits with the reason `arbiter`, and the report has the failure `claim`.
- The machines that operate go on when the arbiter is silent.

The claim is for a job id, and the source gives the jobs of a run to its runners. Thus a machine can do a different job of the same run and size.
The field `claims` of the report has each request with its outcome and its time.

`takeClaim` is the rule of the arbiter as a function with no effect. An arbiter keeps the new book in its log before it sends the answer.

### A pass

```ts
import { createDispatcher } from "@mark1russell7/runner-dispatch";

const dispatcher = createDispatcher({ rules, times, settings, source, provider, now, suffix, stopped });
const report = await dispatcher.pass(signal);
```

1. The pass reads the stop switch, the machines of the provider and the view of each repository of the trust rules. It uses `source.views` when the source has it, and else `source.view` for each repository.
2. The pass makes the plan.
3. The pass removes registrations and destroys machines. The two groups of requests start together.
4. The pass takes the claim of the job when the options have `claim`. Then it makes a registration for each new machine and asks the provider for the machine.

- A request that fails is in the list `failures` of the report. The pass does not throw for it, and the next pass tries again.
- The text of a failure has no one-job configuration. Thus a log can keep each report.
- The field `cut` is `true` when the signal stopped the pass before each request started.
- `createDispatcher` throws a `RangeError` for trust rules, times or settings that are not valid.
- The dispatcher keeps its memory only in the process. After a new start, the first pass adopts each machine of the provider.
- With the stop switch on, a pass makes no machine, and it asks the provider to destroy each machine.
- With a stop switch that the pass cannot read, a pass makes no machine and destroys no machine for the switch.

The tests found these limits. They are properties of the run label, not defects of a pass:

- A job that names only the run label can go to a runner of each size of its run.
- A run from a fork can write the run label of a trusted run. Its job can take the runner of that run.
- The check on the machine then refuses the job, and no step starts. The trusted job waits for the next machine.

### The spans of a pass

Each request of a pass has a span through `@opentelemetry/api`. Without an OpenTelemetry SDK, the spans do nothing.

| Span | The request | Attributes |
| --- | --- | --- |
| `runner_dispatch.machines` | The list of the machines | The count of the machines |
| `runner_dispatch.views` | The views of the repositories | The count of the views, and the count of the failed views |
| `runner_dispatch.register` | The registration of a runner | The machine, its size and its run |
| `runner_dispatch.make` | The start of a machine | The machine, its size and its run |
| `runner_dispatch.destroy` | The end of a machine | The machine |
| `runner_dispatch.remove` | The removal of a registration | The repository and the id of the runner |
| `runner_dispatch.claim` | The claim of a job from the arbiter | The run, the id of the job, and the answer |
| `runner_dispatch.spares` | The counts of the spares for the provider | The count of the spares, and the count of the spares that are ready |

- Each span is a child of the active span. A host that starts a span for its pass has all the requests of the pass in one trace.
- The names of the attributes are those of the semantic conventions, for example `cicd.worker.name` and `cicd.pipeline.run.id`.
- A request that failed sets the status `ERROR` and the attribute `error.type`. No span has the one-job configuration.

### The status

```ts
const status = dispatcher.status();
```

The method `status()` gives the record `dispatch-status/1`. It reads the memory and the last pass that ended. It sends no request and changes nothing.

- The field `capacity` is the largest count of machines in the settings of the running dispatcher.
- The list `runners` has each machine of the memory: its state, the time of its last transition, its run and the job of its runner.
- The field `trust` of a runner tells why the policy trusts its run. It gives the entries of the trust rules that admit the repository, the event and the two actors.
- The list `queue` has the queued jobs of the last pass that got no machine, by run, with the reason.
- A run is held when its reason is in `HELD_REASONS`: `trust`, `label` or `stop`. A person must change a rule, a label or the switch.
- A run with another reason waits. A later pass can give it a machine with no change. The run of a merged pull request has the reason `leftover`.
- A held run of the reason `trust` has the rules that refuse it in its field `trust`.
- The field `trust` is `null` when the last pass did not see the record of the run.
- `statusOf` makes the same record from the trust rules, a memory and a last pass. `admissionOf` gives the answer for one run.

### The measures

`noteReport` adds the report of one pass to the measures. It is a function with no effect. It gives the record of each machine at the end of its life, and of each job at its end.

```ts
import { EMPTY_MEASURES, jobSpans, machineSpans, noteReport } from "@mark1russell7/runner-dispatch";

let measures = EMPTY_MEASURES;
const note = noteReport(measures, report);
measures = note.state;
for (const record of note.machines) log(record, machineSpans(record));
for (const record of note.jobs) log(record, jobSpans(record));
```

- A record `machine-measure/1` has the times of the events of a machine. The events are the request, the operation, the connection of the runner, the job, the end of the work and the end of the machine.
- A record `job-measure/1` has the times that the views showed the job in the queue, started and complete.
- A dispatcher sees an event only in a read. Thus each time is a `Moment`: the event came from `after` to `at`.
- `after` is the start of the last read that did not show the event. `at` is the end of the reads of the pass that showed it.
- The time of an act of the dispatcher is exact. Examples are the request for a machine and a timer.
- `machineSpans` gives the bounds of the spans of a machine: the start, the boot, the idle time, the job, the teardown and the life.
- `jobSpans` gives the bounds of the queue time and the run time of a job.
- The report of a pass gives the facts: `read`, `listed`, `viewed`, `jobs`, `partial` and `asked`.
- The field `partial` names each run whose list of jobs was partial. A job that such a list leaves out does not end its record.
- A view with such a list is not the last read before an event of a job. Thus the bounds start at the last view with full lists.
- A record `peer-measure/1` has the counts of [the other dispatchers](#the-other-dispatchers). `noteReport` gives it in the field `peers` when a pass changed a count.
- The optional field `guestPeakMb` of a machine record is the highest memory in use in the guest, in MiB. It comes from the field `memory` of the reports.
- The provider reads the memory one time in each pass. Thus a short peak between two reads is not in `guestPeakMb`. A record with no read has no field.
- The optional field `hostPeakMb` is the highest memory of the machine on its host, in MiB. It includes the memory of the hypervisor process. Thus a slot of a host must hold it.
- Proxmox VE 9 gives this memory in the list of the VMs, in the field `memhost`. The provider sends no request for it, and an older version gives none.
- The optional field `job` of a machine record is the name of the job of its runner in the workflow. The first view of the name gives it.

A property test on the fake world holds the bounds. It has random times, slow reads, failed reads, partial lists of jobs and new starts of the dispatcher. Each true time is in its bounds.

- The bounds are correct when each view shows each run that is not complete, as the port `JobSource` states.
- The memory of the measures is only in the process. After a new start, the record of an adopted machine has no time of its request.

### The first address of a machine

A machine with no IPv4 address cannot connect its runner. The Proxmox provider thus reads the address of each machine that it made.

- The provider asks the guest agent for the network interfaces at each list, until it finds an IPv4 address.
- The time is the uptime of the VM at the first read that shows the address. Thus it is the true time or later, by one pass at most.
- The loopback address, a link-local address and the address of a container bridge do not count.
- A read that fails does not fail the list. The next list reads again.
- The field `address` of a listed machine is the time in seconds. It is `null` while the machine has no address, and it is absent when the provider does not know it.
- The field `addresses` of the report of a pass has each machine whose address the provider knows or did not find. The record `machine-measure/1` keeps it in its field `address`.

### The network traffic of a machine

Proxmox VE counts the bytes of the network of each VM from its start. The provider reads the counts from the list of the VMs, thus they need no request.

- The field `traffic` of a listed machine has `received` and `sent`, in bytes. `received` is the traffic that went to the machine.
- The field is absent when the machine does not operate, or when a count is not readable.
- The record `machine-measure/1` keeps the largest counts in its field `traffic`. The machine can have more traffic after the last read, thus each count is a lower limit.
- The counts include the traffic on the local network. A cache on the local network thus does not decrease `received` of a machine.
- One machine does one job. Thus the traffic of a machine is the traffic of its boot and of its job.

### The alarms

`noteAlarms` adds the report of one pass to the state of the alarms. It is a function with no effect.

```ts
import { ALARM_RULES, EMPTY_ALARMS, noteAlarms } from "@mark1russell7/runner-dispatch";

let alarms = EMPTY_ALARMS;
const note = noteAlarms(alarms, report, ALARM_RULES);
alarms = note.state;
for (const change of note.changes) log(change.text);
```

| Alarm | Value | Threshold |
| --- | --- | --- |
| `machines.unregistered` | The count of machines in a row that ended as `timer.register` | 3 |
| `jobs.starved` | The time in seconds with jobs that wait, with no busy machine and with no completed job | 3600 |

- `changes` has one record when an alarm starts and one when it stops. Thus an alarm of many hours gives one record, not one for each pass.
- A runner that connects sets the count of `machines.unregistered` to 0. A machine that ends for another reason does not change the count.
- The time of `jobs.starved` does not run while a machine does a job. Thus a job of two hours gives no alarm.
- A job that waits because of the trust rules, its labels, the stop switch, `settings.after` or a closed pull request does not count.
- The state is only in the process. After a new start, each alarm starts at 0.
- `machineFacts` gives the ended machines, the first addresses and the traffic of one pass, for the metrics of a program.

### The summary of the measures

`summarizeMeasures` gives the summary `measure-summary/1` of many records. It is a function with no effect.

```ts
import { isJobMeasure, isMachineMeasure, summarizeMeasures } from "@mark1russell7/runner-dispatch";

const summary = summarizeMeasures({ machines: lines.filter(isMachineMeasure), jobs: lines.filter(isJobMeasure) });
summary.job.queue; // { count: 120, open: 3, quantiles: [{ p: 0.5, low: 41000, high: 52000 }, ...] }
```

- The summary has the count of the records, their period, and a summary of each span of a machine and of a job.
- The summary of a span has the bounds of each quantile. The default levels are 0.5, 0.9 and 0.99.
- The quantile is the nearest rank: the value at the rank `ceil(p * n)` of the `n` sorted times.
- The low bound is the quantile of the low bounds of the spans, and the high bound is the quantile of their high bounds.
- Each span holds its true time. Thus each pair of bounds holds the true quantile, because a sort keeps the order of each pair.
- A span with no high bound counts in `open`. When such spans have the rank of a quantile, the quantile has no high bound.
- The optional field `traffic` has the sum and the quantiles of the bytes that the machines got and sent. It is absent when no record has them.
- The optional list `memory` has the peaks of each job in each size: in the guest and on the host. The largest peak comes first. Choose the size of a machine and of a slot from it.
- `isMachineMeasure`, `isJobMeasure` and `isMoment` examine a record that comes from a log or from JSON.

A property test holds the bounds: for random times and random spans that hold them, each pair of bounds holds the true quantile.

### The double starts

A double start is a job that had machines of two dispatchers or more at one time. `countDoubleStarts` counts them in the records `machine-measure/1` of the dispatchers. It is a function with no effect.

```ts
import { countDoubleStarts, isMachineMeasure } from "@mark1russell7/runner-dispatch";

const starts = countDoubleStarts([...linesOfFirst, ...linesOfSecond].filter(isMachineMeasure));
starts.count; // 0 is the correct value
starts.doubles; // [{ run, jobId: 7, starts: [{ dispatcher: "rda", machine: "rda-100-1-..." }, { dispatcher: "rdb", ... }] }]
```

- The plan gives each new machine the id of a queued job of its run. The field `jobId` of the record keeps this id.
- The plan gives the jobs of a run in the order of their ids. The machines that wait and the registrations of the peers take the first jobs.
- Thus two dispatchers that see one queue give the same id to a second machine for one job.
- The runner of a machine can take a different job of its run. The id tells the job that the machine was for.
- The dispatcher of a machine is the prefix of its name. Each dispatcher has its own prefix.
- Two machines of one dispatcher for one job are not a double start: a machine that fails gets a new machine.
- Two machines whose lives do not overlap are not a double start. `lifetimeOf` gives the life of a machine on the wall clock.
- A record has the field `epoch` when the dispatcher has the option `wall`. The clock of `now` starts at a different time in each process.
- A record with no `epoch` cannot show that its life does not overlap. The count keeps its job, and the field `unproven` counts such jobs.
- A record with no `jobId`, an adopted machine and a request that the provider did not make are not starts.
- A record of a machine that two logs have counts one time.

### The lost machines

A machine can go away while it does a job. GitHub ends such a job some minutes later with the result `failure`. No step has a failure, and the job has no log. `lostMachines` finds these jobs in the jobs of a run and gives the probable cause of each. It is a function with no effect.

```ts
import { lostMachines, lostMachineText, machineJobsOfPages } from "@mark1russell7/runner-dispatch";

const { jobs } = machineJobsOfPages([page]); // the answer of GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs
const lost = lostMachines(jobs, { memoryOf: (job) => (job.name === "test" ? { peakMb: 7374, limitMb: 6144 } : undefined) });
lost.map((each) => each.cause); // ["memory"]
lost.map(lostMachineText);
```

The function uses the first rule that is true:

| Cause | Rule |
| --- | --- |
| `network` | Machines of two hosts or more went away together: the network, or the power of the place. |
| `power` | Two machines or more of one host went away together, and no other job of the host went on. |
| `memory` | The job used more memory than its limit in an earlier run. |
| `unknown` | No rule is true. The text gives the facts that are there. |

- The cause is the most probable one, not a proof. Only the host has the log of its machine.
- The time of a loss is `LOST_WAIT_MS` before the end of the job. Two machines went away together when their times are less than `SAME_LOSS_MS` apart.
- The jobs do not have the memory. The caller gives it with `memoryOf`, for example from the records `machine-measure/1`.
- The host of a runner is the prefix of its name. Give `hostOf` when one host has two dispatchers, or when one dispatcher has two hosts.
- Give the pages of one run. A job that did not end is not in the list.

### The fake world

The entry `@mark1russell7/runner-dispatch/testing` has a source and a provider for tests, on one clock.

```ts
import { countingSuffix, fakeWorld } from "@mark1russell7/runner-dispatch/testing";

const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
world.addRun(run, [{ labels: ["run-100-1"], duration: 3000 }]);
```

- A machine of the world boots, connects its runner, takes one job of its labels, and stops after the job.
- The world starts the check on the machine before each job, with the settings that the dispatcher gave.
- `faults` makes a request fail: `refuse` has no effect, and `lose` has the effect and loses the answer.
- `cancelRun`, `lose` and `halt` cancel a run, remove a machine and stop a machine.
- `jobs()`, `runners()`, `machines()`, `events()`, `peak()` and `secrets()` give the state of the world to a test.
- `countingSuffix` gives the suffixes `00000000`, `00000001` and the subsequent numbers. Thus the names of a test are known.
- `fakeGitHubApi(world, { pageSize })` is a fake REST API of GitHub on the world. Its lists have pages of `pageSize` items at most.
- The option `organizations` names the organizations of the world. A runner of an organization takes a job of each repository of the organization.

## The GitHub source

The entry `@mark1russell7/runner-dispatch/github` has a source on the REST API of GitHub. Its runners register on a repository or on an organization.

```ts
import { createGitHubSource } from "@mark1russell7/runner-dispatch/github";

const source = createGitHubSource({ api });
```

`api` is a client of the REST API. Its one method `request(request, signal)` gives the status and the JSON body of the answer. The client has these tasks:

- It adds the credential and the version of the API to each request.
- It sends a conditional request when it has an answer with an `ETag`. For the status 304, it gives the stored answer with the status 200.
- It limits the rate of its requests, and it waits after a refusal for the rate.
- It throws only when it gets no answer. Each status is an answer.

The client `createRestClient` goes to `@procedures/gh`, the package of the calls of the GitHub API.

### The requests of a view

| Request | Count in one view |
| --- | --- |
| `GET /repos/{repository}/actions/runs?status={status}` | One for each status of `OPEN_RUN_STATUSES`: `queued`, `in_progress`, `requested`, `waiting` and `pending`. |
| `GET /repos/{repository}/actions/runs/{run}` | One for each named run that is not in the lists. |
| `GET /repos/{repository}/actions/runs/{run}/attempts/{try}/jobs` | One for each open run. |
| `GET /repos/{repository}/actions/runners` | One. With an organization, `GET /orgs/{organization}/actions/runners` is one for each pass. |

Each list has pages of 100 items. A longer list needs one request for each page.

- A run in two lists is one run, with its newest try. GitHub starts a new try only after the try before it is completed.
- A named run that is completed or not there (404) is not in the view. A named run with a newer try is in the view with the newer try.
- A job with the status `waiting`, `requested` or `pending` does not wait for a runner yet. The view does not show it.
- A field of the policy that the answer does not give is the empty text. The policy refuses such a run.
- The count of a list of runs with a status is not exact on GitHub. Thus the view accepts a list that ends before its count, and a count that changes between two pages.
- Such a read is a partial read. The view has each run that the source read, one time. When no list has a run that a machine names, the source reads that run with its own request.
- The option `partial` gets the record of each partial read: the repository, the status, the count of the runs and the count of the list. Its field `total` is a counter of these reads.
- The count of the list of the jobs of a run changes while the run adds its jobs. Thus the view accepts a list with fewer or more items than its count, and a count that changes.
- The view then has each job that the source read, one time, and its run has the field `partial`. A job that is not in the list waits for the next pass.
- The option `partialJobs` gets the record of each such read. The record has the repository, the run, its try, the count of the jobs and the count of the list. Its field `total` is a counter of these reads.
- The view throws for a list of runners that changed between its pages, or that does not agree with its count. A missing runner can cause the removal of its machine.
- The check of a runner group has the same strict rule for its list of repositories.
- The view throws for a list of more than 1,000 runs. GitHub gives 1,000 runs at most for a list with a status.
- The view throws for a job status that it does not know and for a run of a different repository. It also throws for a job of a different run and for a runner with no busy field.
- The source examines each repository name before it puts the name in a path. `.` and `..` are not names.

### The requests for a runner

| Request | Answer that the source accepts |
| --- | --- |
| `POST /repos/{repository}/actions/runners/generate-jitconfig` with `name`, `runner_group_id` and `labels` | 201, with the runner id and the one-job configuration |
| `DELETE /repos/{repository}/actions/runners/{id}` | 204, or 404 for a runner that is not there |

- The runner group is 1, the default group of a repository. The option `runnerGroup` changes it.
- The text of an error has the status of the answer, and no part of its body. Thus a one-job configuration does not go to a log.
- The source refuses a registration whose answer has a different runner name.

### The runners of an organization

```ts
const source = createGitHubSource({ api, organization: "octo", runnerGroup: 3 });
```

- With the option `organization`, the runners register on the organization. Each served repository is a repository of the organization.
- The runner requests then go to `/orgs/{organization}/actions/runners`. The runs stay the runs of each repository.
- Each view then has the field `scope` with the value `organization:<name>`. `organizationScope(name)` gives it, with small letters.
- The source refuses a repository of a different owner before it sends a request.
- A runner of an organization can take a job of each repository that its runner group admits.
- A job of a different run can name the run label of the runner. The check on the machine then refuses the job.

### The check of a runner group

`checkRunnerGroup(api, organization, runnerGroup, rules, signal)` reads a runner group of an organization and the repositories of the group. It gives `{ pass, problems }`.

- The group names its repositories. GitHub gives such a group the visibility `selected`.
- The group names each repository of `rules.served`, and no other repository.
- The group admits no public repository. `rules.publicRepositories` set to `true` permits public repositories.
- `judgeRunnerGroup(facts, rules)` gives the same decision from the answers, with no request.
- A problem names a repository or a visibility from the answer. It has no other part of the answer.
- Item R5 adds the program of the service. The program does the check before its first pass, and it stops when the check fails.

### The rate of the requests

The REST API of GitHub has two limits that a dispatcher meets:

- The primary limit is 5,000 requests an hour for a token of a person or of a GitHub App. A conditional request with the answer 304 does not count.
- The secondary limit is 900 points a minute. A `GET` costs 1 point, and a `POST` or a `DELETE` costs 5 points. The documentation does not tell the cost of an answer 304.

One pass for `r` repositories sends `G = 6r + o + n` requests `GET` when each list has one page. Here `o` is the count of the open runs. `n` is the count of the runs that the dispatcher names and the lists do not have. A pass each `p` seconds then uses `60 G / p` points a minute, and each registration and each removal adds 5 points.

For example, 40 repositories with no open run give `G = 240`. A pass each 16 seconds then uses the full limit of 900 points a minute. Thus such a dispatcher needs a longer period, or a token for each group of repositories.

With an organization, the method `views` lists the runners of the organization one time for each pass. The list starts after the runs of each repository of the pass, so it is newer than each run of its views. Each view of the organization then shows the same list.

Thus one pass for `r` repositories of an organization sends `G = 5r + o + n + 1` requests `GET`. For 40 repositories with no open run, `G = 201`. Then a pass each 13.4 seconds uses the full limit of 900 points a minute.

- A failure of the runs of one repository is the failure of its view only.
- A failure of the list of a scope is the failure of each view of that scope.
- A repository that is not of the organization gets an error, and the source sends no request for it.

### What the source does not do yet

- A test with a real credential measures the smallest permissions and the cost of an answer 304.
- The same test measures the labels that GitHub adds to a one-job runner, and the runner group of a repository.
- It also measures if an organization on the Free plan can limit its default runner group to selected repositories.

## The Proxmox provider

The entry `@mark1russell7/runner-dispatch/proxmox` has a provider on the API of Proxmox VE. Each machine is a linked clone of the template of its size, in one pool.

```ts
import { createProxmoxProvider } from "@mark1russell7/runner-dispatch/proxmox";

const provider = createProxmoxProvider({
  api,
  pool: "runners",
  sizes: { small: { node: "pve1", template: 9000, cores: 2, memory: 4096 } },
  vmids: { low: 9001, high: 9099 },
  macPrefix: "02:72:64",
});
```

The option `vmids` is optional. It is a range of VMIDs that only the machines of this provider use:

- Each new machine gets the lowest VMID of the range that is free. The provider asks `GET /cluster/nextid` with each VMID until one is free.
- The provider does not see a VM outside the range, also a VM of the pool with the record of a machine. Thus it does not stop or delete that VM.
- A template of a size is not in the range. `createProxmoxProvider` refuses such options.
- When the range is full, `make` fails, and the dispatcher tries again at a later pass.
- Without the option, Proxmox VE gives the next free VMID of the cluster.

The option `macPrefix` is optional. It is the first three bytes of the MAC address of each machine:

- The last three bytes are the low 24 bits of the VMID. `machineMac(prefix, vmid)` gives the address.
- Before the start, the provider reads `net0` of the clone and sets the new address in it. `withMac` keeps the model and the other options.
- The first byte is a locally administered unicast address. `createProxmoxProvider` refuses another prefix.
- The template of this package asks DHCP with the MAC address as its client id. Thus the same VMID gets the same lease again.
- Without the option, each clone gets a new MAC address. Then each machine takes a new lease, and with many short machines the pool of the DHCP server becomes empty.
- Give each dispatcher on one network its own prefix.
- The token needs the privilege `VM.Config.Network` on the pool for it. Without it, Proxmox VE refuses the change of `net0` with the status 403, and each machine stops with a problem.

The option `memory` is optional. Its default is `true`:

- At each list, the provider reads `/proc/meminfo` of each operating machine through the guest agent. The machine then has the field `memory`.
- The token needs the privilege `VM.GuestAgent.FileRead` on the pool for it. Without it, each read fails with the status 403.
- A failed read is not a failure of the list. The provider tells the first failed read of each sequence.
- With `memory: false`, the provider sends no read.

`api` is a client of the API. Its one method `request(request, signal)` gives the status, the message and the data of the answer. The client has these tasks:

- It adds an API token in the header `Authorization`. A request with a token needs no CSRF token.
- It sends the parameters of a `POST` or a `PUT` as a form body, and the other parameters in the query.
- It trusts the certificate authority of the cluster.
- It throws only when it gets no answer. Each status is an answer.

### The client of the API

The entry `@mark1russell7/runner-dispatch/proxmox-client` has a client of this kind on a transport port. The transport sends one HTTP exchange.

```ts
import { createProxmoxClient } from "@mark1russell7/runner-dispatch/proxmox-client";

const api = createProxmoxClient({ url: "https://pve.example:8006", token, transport });
```

- The token has the form `USER@REALM!TOKENID=SECRET`. The client sends it in the header `authorization: PVEAPIToken=<token>`.
- The URL has the scheme `https`, a host and a port, and no user, path, query or fragment.
- The client encodes each part of a path, and it refuses the parts `.` and `..`. A task id keeps its characters `:` and `@`.
- The parameters of a `GET` or a `DELETE` go in the query. The parameters of a `POST` or a `PUT` go in a form body. The client sorts them by name.
- The message of an answer is the reason phrase of the status line. Proxmox VE puts the text of an error there.
- The data of an answer is the field `data` of the JSON body. A body of a status 2xx that is not JSON is not an answer, thus the client throws.
- No error text and no message has the token. The client replaces it with `[token]`, and it cuts a message to 500 characters.
- The client uses no type of a platform: no `URL` and no `fetch`. Thus it operates on each runtime.

The transport sends the exchange with no change, and it does not follow a redirect. The program of `@runner-dispatch/dispatcher` has a transport on Node.js.

### The steps of a machine

| Step | Request | The provider waits for |
| --- | --- | --- |
| Make | `GET /cluster/nextid` (with each VMID of the range of the option `vmids`), then `POST /nodes/{node}/qemu/{template}/clone` with `newid`, `name`, `pool` and `description` | The task of the clone |
| Size | With the option `macPrefix`, first `GET /nodes/{node}/qemu/{vmid}/config`. Then `PUT /nodes/{node}/qemu/{vmid}/config` with `cores`, `memory`, `net0` and `tags` | The answer |
| Start | `POST /nodes/{node}/qemu/{vmid}/status/start` | The task of the start, then the guest agent |
| Delivery | `POST /nodes/{node}/qemu/{vmid}/agent/file-write`, first for the settings of the check, then for the configuration | The answer |
| Tag | `PUT /nodes/{node}/qemu/{vmid}/config` with the tag `delivered` | The answer |
| Memory | At each list, for each operating machine: `GET /nodes/{node}/qemu/{vmid}/agent/file-read` with `file=/proc/meminfo` | The answer |
| Destroy | `POST /nodes/{node}/qemu/{vmid}/status/stop`, then `DELETE /nodes/{node}/qemu/{vmid}` with `purge` and `destroy-unreferenced-disks` | The task of the stop, then the task of the delete |

- `make` sends only the clone. Each call of `machines` reads the pool with `GET /cluster/resources?type=vm`, and it does the next step of each machine.
- The description of the VM is the record of its machine, as the JSON document `runner-machine/1`. Thus a new provider reads the record of each machine again.
- A machine is `operating` only when it has the tag `delivered`. The provider adds the tag after the two file writes. Thus after a restart, a running machine with no tag is `stopped`.
- The configuration goes in the body of one request: the file write to its path. No problem text and no error text has a part of it.
- A destroy of a machine that is not there succeeds. The provider accepts a repeated destroy in each step.
- The memory of a machine is `MemTotal` minus `MemAvailable` of `/proc/meminfo`, in MiB (`guestMemoryMb`). A failed read gives no memory and does not stop the list.
- The provider tells only the first failed read of a sequence. The option `memory: false` stops the reads.

### The spares of the Proxmox provider

- A spare is a linked clone with the name `spare-<vmid>` and a record `runner-spare/1` in its description. It starts and boots, and it waits for its files.
- To give a spare to a machine, the provider changes the name and the description of its VM. This is one request with the privilege `VM.Config.Options`.
- When Proxmox VE refuses the change, the spare leaves and the machine gets a clone.
- A spare leaves after `SPARE_SECONDS`, 25 minutes. The template stops a machine with no configuration after 30 minutes.
- After a new start, the provider keeps the spares of its pool that fit their size. A spare with a different template, count of cores or memory leaves.
- After a spare that failed, the provider waits for 2 passes, then for 4, to 32 passes at most.
- The time to the first address of a machine from a spare starts when the machine takes the spare.

Two dispatchers in one pool see the spares of each other. Thus give each one its own range `vmids`.

### The faults

| Fault | What the provider does |
| --- | --- |
| A different client takes the VMID before the clone | It tries a new VMID, eight times at most. |
| The clone, the size or the start fails | The machine is `stopped`, and the provider tells the problem. The dispatcher then destroys it. |
| The template has no guest agent | The machine stays `making`, and the provider tells it one time. The timer of the life of the machine ends it. |
| The machine stops before its delivery | The machine is `stopped`. It gets no configuration. |
| A file write fails | The provider tries it again at the next list. The problem text has only the status of the answer. |
| An operator removes the VM | The machine is not in the list. |
| Two VMs of the pool have the name of one machine | The provider keeps the VM of its record, and it tells the problem. |
| A VM of the pool has no record of a machine | The provider does not change it and does not show it. It tells it one time. |

### Why the guest agent, and not cloud-init

A cloud-init file of Proxmox VE is a snippet on a storage of the host. The API cannot write a snippet: its upload accepts only the types `iso`, `vztmpl` and `import`. Thus a snippet needs a different route to the host, and it stays on the disk of the host. The guest agent writes the file into the guest, with one request of the API.

### The template

The provider does not make the template. Each template obeys these rules:

- It is a template of Proxmox VE, outside the pool. Thus the token cannot change it or delete it.
- It has the option `agent: 1`, and its image starts `qemu-guest-agent`.
- It does not have the tag `delivered`. The provider removes such a tag from a clone.
- The image makes the folder `/run/runner-dispatch` at each start. `/run` is a file system in memory, so the configuration does not go to a disk.
- A path unit of systemd watches `/run/runner-dispatch/configuration`. Its service reads the file, removes it and starts the runner with it.
- The job-started program reads its settings from `/run/runner-dispatch/check.json`.
- The image stops the machine after its one job. It also stops the machine after a limit of time with no job.

The option `files` of the provider changes the two paths.

### The build of the template

The program `runner-dispatch-build-template` makes such a template on a node of Proxmox VE 9, and checks one clone of it. The entry `@mark1russell7/runner-dispatch/template` has the same build as functions on a port (`buildTemplate`, `smokeTemplate`).

```sh
runner-dispatch-build-template --ssh root@pve1           # builds the template 9000, or stops when it is there
runner-dispatch-build-template --ssh root@pve1 --smoke   # starts one linked clone, checks it, and removes it
runner-dispatch-build-template --smoke --clone 9001      # the same, with the VMID 9001 for the clone
runner-dispatch-build-template --refresh 9000,9001       # builds the older of two templates again
runner-dispatch-build-template --print-user-data         # writes the cloud-init file of the build boot
```

The program starts on a computer with Node.js 22 or later. With `--ssh`, each command goes to the node through ssh, with each argument in quotes. With no `--ssh`, the program starts the commands on its own computer, thus on the node as root. The options `--vmid`, `--name`, `--storage`, `--snippets`, `--bridge`, `--disk-gb` and `--work` change the defaults. With `--smoke`, the option `--clone` gives the VMID of the clone, for example a VMID of the range of the provider. The check refuses a VMID that is not free. `--help` tells each option.

The build has these steps:

1. It downloads the Debian 13 cloud image of a fixed date to the node, and compares its SHA-512.
2. It makes the VM with the guest agent, a disk of `--disk-gb` GB and a cloud-init file. The cloud-init file installs the guest agent, and it writes each file of the guest (`GUEST_FILES`).
3. Each install step (`installSteps`) goes through the guest agent as a command with its arguments. No step starts a shell. The steps:
   - The libraries of the runner program and the usual tools of a job.
   - A browser: the Chromium of Debian. A link at `/opt/google/chrome/chrome` gives it to a job that asks Playwright for the channel `chrome`, as on the runner images of GitHub.
   - The display and the fonts of the browser tests (`BROWSER_TEST_PACKAGES`): the packages that `playwright install-deps chromium` adds. A job has no sudo, so the template has them.
   - The runner program of a fixed version, with a comparison of its SHA-256.
   - This package of a fixed version from npm, with a comparison of its SHA-512.
   - The units of systemd and the network file of the clones. No cloud-init and no ssh in a clone.
4. The build stops the VM, removes the cloud-init drive and makes the template.

A failure stops the build with the name of its step, and the VM stays for a read. The check of a clone (`SMOKE_CHECKS`) examines the units, the folder in memory, the programs and the browser. It also examines the machine id, DNS, a request to GitHub and ssh. The clone goes at the end, also after a failure.

The life of a clone:

- At its start, the clone gets its address from DHCP and makes its own machine id.
- The provider writes `check.json`, then `configuration`, into `/run/runner-dispatch`. The folder is in memory.
- The path unit `runner-dispatch.path` then starts the program `build/cli/start-runner.js` of the package, with the Node.js of the runner program. The program reads the configuration, removes the file and starts the runner program for one job as the user `runner`.
- Before the first step of the job, the job-started script starts the check on the machine.
- After the job, the machine stops. It also stops after a failure of the program, and after 8 hours.
- A clone that gets no configuration in 30 minutes stops: the timer starts the program `build/cli/idle-stop.js`.

The programs of a machine import only modules of Node.js and of this package, because the install puts no `node_modules` folder on the machine. A test holds this rule.

A new version: `TEMPLATE_DOWNLOADS` has the URL and the hash of each download. A new runner program must pass the probes of the check on the machine first (R2 in `docs/ROADMAP.md`). The tests in `src/template.test.ts` start the build and the check of a clone on a stand-in node.

### The caches of the template

A clone starts with an empty store of pnpm, thus each job downloads its packages again. With `--caches`, the template has the packages, the browsers and the Docker images of the usual jobs:

```json
{
  "format": "template-caches/1",
  "lockfiles": ["https://raw.githubusercontent.com/octo/app/main/pnpm-lock.yaml"],
  "browsers": ["chromium"],
  "images": ["postgres:18"],
  "npmProxy": "http://192.0.2.10:4873",
  "dockerMirror": "http://192.0.2.10:5000"
}
```

```sh
runner-dispatch-build-template --refresh 9000,9001 --caches caches.json
```

- `lockfiles`: `pnpm fetch` puts the packages of each lockfile into the store of the user `runner`. It compares each package with its hash in the lockfile, and it starts no script of a package. The runner program gives the jobs the path of the store as `pnpm_config_store_dir`, which pnpm 11 and later read.
- `browsers`: the Playwright of each lockfile installs these browsers. Thus their versions are the versions of the jobs.
- `images`: Docker of Debian, and a copy of each image.
- `npmProxy`: an npm registry on the local network. The jobs read each package from it, thus each job needs it. The hashes of a lockfile also hold for its packages.
- `dockerMirror`: a mirror of Docker Hub on the local network. Docker asks Docker Hub when the mirror does not answer.

The rules of the caches:

- A user with no rights gets the packages and the browsers. The build stops its processes and removes it. Then the user `runner` gets the files.
- A cache that fails does not stop the build. The result and the output name it with its reason, and the job downloads its files as before.
- The check of a clone examines each cache that the build filled, the npm registry and the mirror.
- Each cache has one span `runner_dispatch.cache` with its kind and its name.
- An URL has no name, no password and no query, because the log shows it. Thus a lockfile of a private repository does not operate here.
- Docker starts at its first use, thus the boot of a clone does not wait for it.
- The user `runner` is in the group `docker`, and that group has the rights of root on the machine. The machine does one job and then goes. Do not set `images` or `dockerMirror` when a job must not have these rights.
- The caches need space. Give the template a larger disk with `--disk-gb`.

### The refresh of the template

A template gets old: its packages have no new security updates. With `--refresh`, the program builds a second template next to the one in use. A timer of the node can start it each night.

```sh
runner-dispatch-build-template --refresh 9000,9001 --pool runner-templates   # builds the older one of the two again
```

1. The current template is the one with the tag `runner-current`. Without a tag, it is the newest one.
2. When the current template is younger than `--max-age` hours (default 20), nothing changes.
3. The program deletes the other template, builds it again and checks one clone of it.
4. When each check passes, the new template gets the tag, and the old one loses it. Otherwise the new template goes, and the current one stays.

- Give a size the field `secondTemplate`, for example `{ "node": "pve1", "template": 9000, "secondTemplate": 9001 }`. The provider follows the tag at its next list.
- The machines that operate keep their template. The spares of the old template leave, and new spares come from the current one.
- The result `busy` tells that a clone still uses the old template. Then the exit code is 1, and the next refresh tries again.
- Proxmox VE deletes the permissions of a VM together with the VM. Thus give the token its privileges on a pool of the templates, and give that pool with `--pool`. The pool of the machines is not good: the token can delete each VM in it.
- The program does not touch a VM that does not have the tag `runner-dispatch`. For a template of an older build, add the tag by hand.
- Do not start two refreshes at one time. A `oneshot` service with a timer obeys this rule.

The function `refreshTemplate` of the entry `./template` is the same operation on a port.

### The privileges of the token

Give these privileges to the token and to its user. A token with separate privileges gets only the privileges that its user also has.

| Path | Privileges | Why |
| --- | --- | --- |
| `/pool/{pool}` | `VM.Allocate`, `VM.Audit`, `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Options`, `VM.PowerMgmt`, `VM.GuestAgent.FileWrite`, `VM.GuestAgent.Audit`, `Pool.Audit` | The clones and their steps |
| `/pool/{pool}` | `VM.Config.Network`, only with the option `macPrefix` | The MAC address of each clone |
| `/pool/{pool}` | `VM.GuestAgent.FileRead`, only with the option `memory` (the default) | The memory of each operating machine |
| `/vms/{template}`, or `/pool/{pool of the templates}` | `VM.Clone`, `VM.Audit` | The source of each clone. [A refresh](#the-refresh-of-the-template) needs the pool. |
| `/storage/{storage}` | `Datastore.AllocateSpace` | The disks of the clones |
| `/sdn/zones/{zone}/{bridge}` | `SDN.Use` | The network bridge of the clones |

- `checkPrivileges` of the entry `./proxmox-client` compares the token with each row. It sends only reads, and it gives one problem for each missing privilege.
- A size with `secondTemplate` needs one of its two templates. A refresh deletes the older one and builds it again. Thus a service that starts at that time operates, and the check gives a warning for the template that is not there.
- The options name no storage and no bridge. Thus `checkPrivileges` reads the configuration of each template, and `templateNeeds` gives its last two rows.
- `templateNeeds` takes only the bridges `vmbr<number>`, in the zone `localnetwork`. For a bridge with another name, examine the last row by hand.
- These privilege names are the names of Proxmox VE 9. Proxmox VE 8 has no `VM.GuestAgent.*` privileges. There, `VM.Monitor` replaces them, and it also permits each other command of the guest agent.
- A clone joins the pool only at the end of its task. Thus the provider keeps the task of each clone, and it reads the task with no privilege on the VM.
- A stolen token can make, change, stop and delete the VMs of the pool, and write files into them. It cannot touch a VM outside the pool.

### What the provider does not do yet

- A test on a real host measures the steps, the privileges and the times. The program of the service is in `@runner-dispatch/dispatcher`.

## The folder provider

The entry `@mark1russell7/runner-dispatch/folder` has a provider on a store of folders. Each machine is one folder of the store, with the name of the machine. A starter on the host starts the runner program from each folder.

```ts
import { createFolderProvider } from "@mark1russell7/runner-dispatch/folder";

const provider = createFolderProvider({ store });
```

`store` is the port `FolderStore`. It lists the folders and the files of a folder, and it reads, writes and removes them. A write is complete or absent, and only the accounts of the dispatcher and of the starter can read a file. The entry `testing` has `fakeFolders`, a store in memory.

### The files of a folder

| File | The writer | The content |
| --- | --- | --- |
| `machine.json` | The provider | The record of the machine, as the document `runner-machine/1` of the Proxmox provider |
| `check.json` | The provider | The settings of the check on the machine, as the document `machine-check/1` |
| `configuration` | The provider, last | The one-job configuration of the runner. The starter removes the file when it reads it. |
| `started` | The starter, before the start of the runner | The record of the start |
| `exited` | The starter, after the end of the runner | The record of the end |
| `stop` | The provider, for a destroy of a runner that operates | Nothing |

### The status of a machine

| Files | Status |
| --- | --- |
| `exited` | `stopped` |
| `started`, with no `exited` | `operating` |
| `configuration`, with no `started` | `making`: the starter did not start the runner |
| None of the three | `stopped`: the machine has no configuration, thus it cannot operate |

- `make` refuses a folder that is there. Thus a provider does not write into the folder of a different machine.
- `destroy` of a runner that operates writes `stop`, and it keeps the folder. The starter stops the runner and writes `exited`. The next destroy removes the folder.
- A folder with no record of a machine with its name is not in the list. The provider does not change it or remove it, and it tells it one time.
- No problem text and no error text has a part of the configuration.

### Why a folder

- The dispatcher needs the token of the source. The runner program and its jobs need no token. Thus they operate in different processes, and they share only the folders.
- On a host with one account for each part, the starter cannot read the token, and the dispatcher cannot start a job.
- A dispatcher that starts again reads the record of each machine from its folder.

### The rules of the starter

The starter is the part on the host. It obeys these rules:

- It starts only a folder with the file `configuration` and no file `started`. It writes `started` first. Then it reads and removes `configuration`.
- The job-started program of the runner reads the file `check.json` of the folder.
- It writes `exited` after each end of the runner, also after a start that failed.
- It stops the runner of a folder with the file `stop`, and then it writes `exited`.

## The tests

Property tests on `fast-check` hold the rules of the policy:

- A run from a fork is not trusted, for each value of the other fields.
- The two refused events are not trusted, also when the rules list them.
- The function agrees with a second statement of the rules.
- A list that loses entries adds no trust.
- A value of each type gives no trust and no error.

Tests hold the check on the machine:

- A pull request from a fork does not pass, for each value of the other fields.
- The job of a different run does not pass.
- The check passes no job that the policy of the dispatcher refuses.
- The check agrees with a second statement, from the facts of a job.
- Two machines with different rules write the same lines when the same rules refuse a job.
- A test starts the program as a process, and it gets the exit codes 0, 1 and 2.
- The program imports only files of this package and modules of Node.js.

Tests hold the life of a machine:

- The document has no problem in the checks of `@mark1russell7/algebra`, and its schema accepts the document.
- The document agrees with a second statement of each state and each event.
- No transition goes back, and each path of the document ends in `destroyed`.
- A loop with random reports and random times records each life. Each record replays on the document with no problem.
- In that loop, the work of each machine ends in the longest life.
- A machine that gets no report goes to `done` by its timer. Then the dispatcher asks the provider again after each wait.
- The tables and the diagram of this file agree with the document.

Tests hold the dispatcher:

- A property test holds the rules of a plan for each memory and each set of facts.
- On the fake world, each served job of a trusted run ends one time, also after a new start of the dispatcher.
- No machine starts for a run that the policy does not trust, and no step of a job of that run starts.
- A machine does only a job of its run, and the count of machines is not more than the capacity.
- After the requests stop to fail, each served job ends, and no machine and no registration stays.
- After the pass that reads the stop switch on, no machine starts, and no machine stays.
- No report and no failure text has a one-job configuration.

Tests hold the first list:

- A table of tests holds the order for a branch, an id, two lines, a bad line and a run of two lines.
- A property test holds the order for random runs and random lists. The runs that the list does not name keep the order of their id.
- The list does not change the count of the machines of a pass.
- A list that names no run of the view gives the same plan as no list.
- A missing file, an empty file and a file with an error give the old order, and the pass has no failure.

Tests hold the other dispatchers:

- A table of tests holds the registrations that cover a job: the prefix, the run, the try, the size and the busy field.
- A property test holds the count for random views. The machines of a run are at most its queued jobs, less its own machines that wait, less the free registrations of the peers.
- A job gets no machine before the time `after`, and one machine at the time.
- On the fake world, two dispatchers make one machine for each job, and no dispatcher removes a registration of the other.
- When the first dispatcher is down, the second dispatcher takes each job after the time `after`.

Tests hold the GitHub source:

- On the fake world, the GitHub source gives the view of the fake source at each pass. The pages of the fake API have 1 to 4 items.
- A dispatcher on the GitHub source does each served job one time, and no step of a job of a fork starts.
- Tests with written answers hold each refusal: a bad shape, a list of runners that changed and a count that does not agree. They also hold an unexpected status.
- A table of tests holds the partial reads: a short list of runs, or a changed count, gives the runs that the source read.
- A second table holds the lists of jobs. A short list, or a list with one item more than its count, gives the jobs that the source read.
- A test has one runner with two jobs and a short list that shows only the completed job. The machine stays until its other job ends.
- No error text has a part of the body of an answer.
- The source sends no request for a repository name that is not valid, and no request after the signal stops.

Tests hold the Proxmox provider, on a fake API of Proxmox VE:

- A machine is `operating` only after the two files in the guest have their exact text.
- The configuration is only in the body of the file write to its path.
- Each fault of the table of the faults has a test.
- A new provider shows a delivered machine as `operating`, and a different machine as `stopped`.
- A property test does random steps: makes, lists, ticks, destroys, stops, removals and failed tasks.
  - Each configuration goes only to its own machine, and no problem text has a part of it.
  - The provider changes no VM outside its own machines, and it changes the template only by a clone.
  - After a destroy of each machine, the pool has only the VM of a different owner.
- Four changes of the provider make the tests fail: no write of the configuration, no tag check, no stop check and no tag removal.

Tests hold the client of the API:

- Each method puts its parameters in the correct place, with the token in a header.
- A property test sends random paths and parameters through a wire. The fake Proxmox VE reads the same path and the same parameters.
- A property test holds the form encoding. For each code unit and each lone surrogate, the body agrees with `URLSearchParams`.
- No error text and no message has the token.
- The provider makes, delivers and destroys a machine on the fake Proxmox VE through the client and the wire.
