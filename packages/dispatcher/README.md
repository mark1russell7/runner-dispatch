# @runner-dispatch/dispatcher

The dispatcher of `runner-dispatch`, declared as one service of `@mark1russell7/service`. The package is private, and it is not on npm.

The package declares the service. The entry `src/program.ts` joins it with the source of GitHub and one provider: Proxmox VE or a store of folders.

## The declaration

```ts
import { declare, PROFILES } from "@runner-dispatch/dispatcher";

const builder = declare({
  rules,
  times,
  settings,
  source,
  provider,
  stopped,
  loop: { sleep: 5, bound: 2, retry: 1, retryMax: 2, close: 0.5 },
  profile: PROFILES.daemon,
  onReport: (report) => log(report),
});
const description = builder.describe();
```

- `declare` starts nothing. `describe()` gives the declaration as data, and `run()` starts the service.
- The loop of the passes is the worker `passes` of the service, with one lane.
- `rules`, `times`, `settings`, `source` and `provider` are the parts of a dispatcher of `@mark1russell7/runner-dispatch`.
- `stopped` reads the stop switch. Each request of a pass gets the signal of the pass.
- `onReport` gets the report of each pass. A report has no one-job configuration, thus a log can keep it.
- `onError` gets each pass that failed, with the count of failures in sequence.
- `clock`, `random` and `suffix` are for tests. Give the same clock to `run()`.
- `declare` throws a `RangeError` for trust rules, times, settings or loop times that are not valid.

## The times of the loop

Each time is in seconds, and each time is above 0.

| Field | Value |
| --- | --- |
| `sleep` | The time from the end of a pass to the start of the next pass. |
| `bound` | The most time of one pass. At it, the loop stops the pass, and the pass is a failure. |
| `retry` | The wait after the first pass that failed. Each failure after it makes the wait two times longer. |
| `retryMax` | The longest wait after a pass that failed, before its jitter. The jitter adds the time `retry` at most. |
| `close` | The most time of the close of the loop, at the shutdown of the service. |

The timers of a machine use the time `pass` of the times of a machine: it is the longest time between two passes. Thus the loop keeps this rule:

```text
bound + max(sleep, retryMax + retry) <= pass
```

- `longestGap(loop)` gives the left side of the rule.
- `loopProblems(loop, pass)` gives each problem of the times as one sentence. `declare` refuses times with a problem.
- A pass with a failed request is a failure of the loop. A pass that the signal cut is also a failure.
- After a failure, the loop waits longer before the next pass. The rule holds the cost of that wait.

## The liveness

The check `passes-progress` fails when no pass ended in the time `pass`. It gates the liveness of the service.

- A port that does not read its signal makes a pass that does not end. The loop cannot stop that pass.
- The liveness then fails. A supervisor that reads it starts the process again.
- The new process adopts each machine of the provider. Thus no machine stays without a dispatcher.
- The check passes before the first pass. The startup of the service has its own time.
- No check gates the readiness of the service. The status host is the only listener, and it reads only memory.

## The status procedure

The procedure `dispatcher.status` of `@procedures/client` gives the status record `dispatch-status/1` of the dispatcher. Its input is an empty object.

```ts
import { callerOf } from "@procedures/client";
import { declare, dispatcherFor, dispatcherModule, STATUS_PATH } from "@runner-dispatch/dispatcher";

const dispatcher = dispatcherFor(options);
const builder = declare({ ...options, dispatcher });
const status = await callerOf(dispatcherModule(dispatcher))([...STATUS_PATH], {});
```

- The record has each runner machine, its job and the trust rule of its run, and the jobs that wait or are held.
- The field `capacity` is the live setting of the running dispatcher. Compare it with your own record of the host. A difference shows a change by hand.
- The procedure reads the memory of the dispatcher. It sends no request and changes nothing. Its effects declare no write.
- The procedure refuses an input with a field. It examines its output with the schema of the record.
- A host makes one span for each call with `tracingInterceptor`, and it counts the calls with `metricsInterceptor`.
- `dispatcherFor` makes the dispatcher of the loop. Give it to `declare` and to `dispatcherModule`. Then the procedure reads the running loop.
- A program with the field `status` serves the procedure over HTTP. Refer to [the status host](#the-status-host).

The procedure `dispatcher.alarms` gives the value, the threshold and the state of each alarm. Give the prepared program to `dispatcherModule` as its second argument:

```ts
import { ALARMS_PATH } from "@runner-dispatch/dispatcher";

const alarms = await callerOf(dispatcherModule(dispatcher, prepared))([...ALARMS_PATH], {});
```

### The status host

A program with the field `status` serves `dispatcher.status` and `dispatcher.alarms` over HTTP. A reader in another process uses them:

```json
"status": { "port": 9465 }
```

```ts
import { Client, HttpTransport, ms } from "@procedures/client";

const client = new Client({ transport: new HttpTransport({ baseUrl: "http://127.0.0.1:9465/api", timeout: ms(3000) }) });
const status = await client.call({ service: "dispatcher", operation: "status" }, {});
```

- `statusHost` makes a procedures host of `@procedures/peer`. The service of the dispatcher declares its server and its listener.
- The base URL is `http://<host>:<port>/api`. A call goes to the dispatcher of the loop, thus it tells the state of the last pass.
- The host serves only the two procedures. Its policy is read-only, and it refuses a module with a procedure that writes.
- The default host is the loopback address `127.0.0.1`. The program refuses `0.0.0.0` and `::`.
- Bind the loopback address or the address of a private interface only. The host has no token, thus each caller that reaches the port can read the status.
- The status has the names of repositories and the actors of runs. Do not let a public network reach the port.
- The baggage of a call goes into the context only from a caller on the loopback address. The trace context of each caller goes into the span.
- Each call gets a span, and the host counts the calls, the errors and the time of each procedure. The telemetry goes to the one context of the service.
- The log lines of the host go to the diagnostics of the dispatcher, not to the console.
- Each call has a time limit of 5 s. A reader that stops or cuts its connection does not stop the daemon.
- The shutdown of the service closes the listener.
- With no field `status`, the program starts no host, as before.

## The alarms and the metrics

The program follows [the two alarms](../runner-dispatch/README.md#the-alarms) at each pass. It writes a line `alarm` when an alarm starts and when it stops:

```json
{ "event": "alarm", "alarm": { "kind": "machines.unregistered", "on": true, "at": 900000, "value": 3, "threshold": 3, "text": "..." } }
```

The program also records these metrics through `@opentelemetry/api`:

| Metric | Type | Attributes |
| --- | --- | --- |
| `runner_dispatch.machine.ends` | counter | The kind of the end, the size, and the address: `present`, `absent` or `unknown` |
| `runner_dispatch.machine.address.duration` | histogram, in seconds | The size |
| `runner_dispatch.machine.start.duration` | histogram, in seconds | The size, and `runner_dispatch.machine.spare`: `true` for a machine from a spare |
| `runner_dispatch.spare.wanted`, `.ready` and `.total` | gauges, only with `settings.spares` | None |
| `runner_dispatch.machine.memory.peak` | histogram, in bytes | The size, and `cicd.pipeline.task.name`: the name of the job |
| `runner_dispatch.machine.host.memory.peak` | histogram, in bytes | The same attributes. The value is the memory of the machine on its host |
| `runner_dispatch.machine.received` | histogram, in bytes | The size |
| `runner_dispatch.machine.sent` | histogram, in bytes | The size |
| `runner_dispatch.machine.unregistered` | gauge | None |
| `runner_dispatch.job.starved` | gauge, in seconds | None |
| `runner_dispatch.pass.duration` | histogram, in seconds | The outcome of the pass: `ok`, `failed` or `cut` |
| `runner_dispatch.request.failures` | counter | The name of the request |
| `runner_dispatch.machine.made` | counter | The size |
| `runner_dispatch.machine.destroys` | counter | None |
| `runner_dispatch.runner.removals` | counter | None |
| `runner_dispatch.machine.adopted` | counter | None |
| `runner_dispatch.machine.count` | gauge | The state of the machine |
| `runner_dispatch.machine.capacity` | gauge | None |
| `runner_dispatch.job.waiting` | gauge | The reason of the wait |
| `runner_dispatch.first.runs` | counter | None |
| `runner_dispatch.first.machines` | counter | None |
| `runner_dispatch.first.bad_lines` | gauge | None |
| `runner_dispatch.machine.phase.duration` | histogram, in seconds | The phase and the size |
| `runner_dispatch.job.phase.duration` | histogram, in seconds | The phase |
| `runner_dispatch.github.calls` | counter | The name of the call, its answer and its credential |
| `runner_dispatch.github.remaining` | gauge | The resource of the limit, as GitHub names it, and the credential |
| `runner_dispatch.github.wait` | gauge, in seconds | The credential |
| `http.client.request.duration` | histogram, in seconds | The method, the server and the status, from the semantic conventions |

- The kind of an end is the event that ended the work of the machine, for example `job.completed`, `timer.register` or `provider.failed`.
- The three metrics of the first list are there only for settings with the field `firstFile`.
- `runner_dispatch.first.runs` counts a run one time, at the pass in which the run starts to want a machine and a line names it.
- A first list that the program cannot read counts in `runner_dispatch.request.failures`, with the request name `first-list`.
- A phase has the longest time that the reads permit.
- No attribute of a metric has the name of a machine or the id of a run.
- Each alarm that starts or stops is also an event: a log record with the event name `runner_dispatch.alarm`.
- `ALARM_QUERIES` of `src/telemetry.ts` has one PromQL query for each alarm. The query gives a value only while its alarm is on.

### The calls to GitHub

The other clients of the same user share the primary limit of a token of that user. With [a GitHub App](#the-github-app), the dispatcher has a limit of its own. The program tells what its own calls cost:

- `runner_dispatch.github.call` names the call: `runs`, `runs-newest`, `run`, `jobs`, `runners`, `runner-group`, `runner-group-repositories`, `register`, `remove`, `installation` or `installation-token`.
- `runner_dispatch.github.credential` names the credential: `token` for the token of the environment, `installation:<id>` for an installation, or `app:<id>` for the App itself. It has no secret.
- `runner_dispatch.github.answer` has one of these values:

| Answer | Meaning |
| --- | --- |
| `ok` | A full answer. It counts against the primary limit |
| `not-modified` | An answer 304. It costs nothing, and the client gives the stored answer |
| `refused` | A refusal of GitHub for the rate |
| `held` | The client did not send the call, because the wait for the rate was too long |
| `error` | Each other status, and a call with no answer |

A pass for one repository with no open run sends 7 calls. A pass adds one call for the jobs of each open run. In a pass with no change, each answer is a 304.

After a refusal, or when no call is left, the client sends nothing until the time that GitHub gives. It uses `retry-after`, or `x-ratelimit-reset` when no call is left. The program then writes one line:

```json
{ "event": "github-wait", "wait": { "waitMs": 601000, "remaining": 0, "refusals": 1 }, "credential": "installation:34" }
```

- A wait gives one line, not one line for each pass. It gives a new line only when its end moves by more than 5 s.
- The passes in the wait fail, and they start no machine. The next pass after the wait reads each list again, thus no job is lost.
- Each credential has its own limit and its own wait. A wait of one installation does not hold the calls of another credential.
- A query on `runner_dispatch.github.remaining` gives an alarm before the limit is used up.

### The spans and the log records

- Each pass has the span `runner_dispatch.pass`. It is the root of a trace, and it has the counts of the report.
- The attribute `runner_dispatch.pass.leftover` is the count of the jobs that wait because their pull request is merged or closed.
- The log record of the pass has the ids of these runs in `runner_dispatch.pass.leftover.runs`. A change of these runs gives a line `pass`.
- Under the span of the pass, each request has a span, for example `runner_dispatch.make`. The [README of the library](../runner-dispatch/README.md#the-spans-of-a-pass) lists them.
- Under a request, each HTTP exchange with GitHub or Proxmox VE has a CLIENT span. No header and no body goes into a span.
- The program sends no trace header to GitHub or Proxmox VE.
- A pass that is cut or has a failed request sets the status of its span to `ERROR`.
- Each line that the service logs is also a log record with an event name, for example `runner_dispatch.machine_measure`. The record has the trace of its pass.
- The lines of JSON stay, because `runner-dispatch-measures` reads them.

### The export of the telemetry

The service starts the context of OpenTelemetry with `run()` of `@mark1russell7/service`. The program registers no SDK of its own.

- With `OTEL_EXPORTER_OTLP_ENDPOINT`, the service sends its spans, metrics and log records to that address. Without it, nothing leaves the process.
- The default protocol is `http/json`. Set `OTEL_EXPORTER_OTLP_PROTOCOL` for another protocol. Only the packages of `http/json` come with the program.
- The modes `--check` and `--round` export nothing.

```ini
Environment=OTEL_EXPORTER_OTLP_ENDPOINT=http://sink.example:4318
```

Then `GET /api/events?name=runner_dispatch.alarm` of the sink gives the alarms. The name `runner_dispatch.pass` gives the passes.

### The push of an alarm

With the field `push`, the program sends a notification through [ntfy](https://ntfy.sh) when an alarm starts:

```json
{ "push": { "server": "https://ntfy.example" } }
```

- The field `push.server` is optional. The default is the public server.
- The topic is a secret, thus it is not in the document. Give it in `RUNNER_DISPATCH_NTFY_TOPIC`, or give its file in `RUNNER_DISPATCH_NTFY_TOPIC_FILE`.
- A person who knows a topic of the public server can read it. Use a long random topic.
- The program starts the procedure `notify.send` of `@procedures/notify`. The title has the prefix of the dispatcher and the name of the alarm.
- A push that fails goes out again after 60 s, while the alarm is on. Each failure gives a line `problem` and an error record.
- The program sends no push when an alarm stops.
- A protected topic with an access token is not possible yet.

```ini
LoadCredential=ntfy.topic:/etc/runner-dispatch/ntfy.topic
Environment=RUNNER_DISPATCH_NTFY_TOPIC_FILE=%d/ntfy.topic
```

### A drill of the alarm

A drill shows that the alarm `machines.unregistered` comes when the machines get no address. The alarm needs three machines that end with no registration.
The time to the alarm depends on the count of the machines that wait at the same time. These times are from the tests, with `register` at 300 s and `loop.sleep` at 20 s:

| The waiting jobs | The capacity | The time to the alarm |
| --- | --- | --- |
| 1 | 2 | 1,120 s |
| 2 | 2 | 780 s |
| 3 | 3 | 360 s |
| 4 | 1 | 1,200 s |

On a real host, the time to clone and to destroy a machine comes on top of each round. Three jobs and the capacity 3 need only one round.
With the capacity 2, a drill with a limit of 15 minutes has only 120 s for these times.

1. Build a template on the normal bridge, because the build needs the network. Then move the device `net0` of that template to a bridge with no DHCP server.
2. Write a second program for that template. Give it its own `settings.prefix`, `proxmox.vmids` and stop file, and a repository that no other dispatcher serves.
3. Set `settings.capacity` to 3, `register` to 300 and `loop.sleep` to 20. Use a small size when the host has not much memory.
4. Set the field `push` and the endpoint of OTLP.
5. Start the program with `--check`. It examines the privileges of the token, also on a bridge with a name like `vmbr9`.
6. Queue three jobs at the same time, then start the daemon.
7. Look for the line `alarm`, the event `runner_dispatch.alarm` in the sink, and the push.
8. Cancel the jobs. Make the stop file, and wait until no machine is there. Then stop the daemon.

## The shutdown

- A shutdown stops the loop, and it leaves each machine. The next start finds each machine in the list of the provider.
- The stop switch is the way to destroy each machine.
- `PROFILES.local` is for the computer of a developer. `PROFILES.daemon` is for a host under a supervisor.
- With the profile `daemon`, a second signal has no effect. Thus a pass in work ends.
- The time `bound` is less than the drain time of the profile. If not, the drain can cut a pass.
- The time `close` is less than the time of the profile for the close of the transports.
- `lint` of `@mark1russell7/service` examines these two times in the declaration. It gives the finding `violated` for a time that is too long.

## The program

The entry `src/program.ts` joins the parts into one program. A program is one document `dispatcher-program/1`, with no secret:

```json
{
  "format": "dispatcher-program/1",
  "rules": { "format": "trust-rules/1", "repositories": ["octo/app"], "events": ["push"], "actors": ["octo"] },
  "times": { "format": "machine-times/1", "make": 300, "register": 300, "idle": 120, "job": 3600, "retry": 5, "retryMax": 40, "pass": 60 },
  "settings": { "format": "dispatch-settings/1", "prefix": "rd", "capacity": 2, "sizes": ["small"], "standard": "small" },
  "loop": { "sleep": 15, "bound": 3, "retry": 2, "retryMax": 10, "close": 0.5 },
  "profile": "daemon",
  "stop": "/var/lib/runner-dispatch/stop",
  "github": { "organization": "octo", "runnerGroup": 3 },
  "proxmox": { "url": "https://pve.example:8006", "pool": "runners", "sizes": { "small": { "node": "pve1", "template": 9000 } } },
  "probes": { "port": 9464 },
  "status": { "port": 9465 }
}
```

- The fields `rules`, `times` and `settings` are the three documents of the package `@mark1russell7/runner-dispatch`.
- The loop keeps the time `pass` of the machines. `parseProgram` gives a problem for a loop that breaks it.
- The drain of each profile has a cap of 4 s. Thus the bound of a pass is less than 4 s, or `lint` finds it `violated`.
- The field `drain` is optional. It changes the cap of the drain, in seconds, from more than `loop.bound` to 60 s. Thus a longer pass ends at a shutdown.
- With 60 s of drain and the other phases (6 s), the shutdown stays in the stop time of systemd: 90 s.
- A pass reads the jobs of GitHub and registers each new machine. With many queued jobs, that work can take more than 4 s. Then give a longer bound and a longer drain, for example `"bound": 30` and `"drain": 35`.
- The field `stop` is the path of the stop file. When the file is there, the stop switch is on.
- The field `settings.firstFile` is optional, for example `/var/lib/runner-dispatch/first`. It is the absolute path of [the first list](../runner-dispatch/README.md#the-first-list): the runs that get a machine before the other runs.
- Give the user of the service the right to read the first list. The program reads it at each pass, and it does not write it.
- With `DynamicUser=yes`, the service cannot read a folder that only root can read, for example `/etc/runner-dispatch` with mode 700. A read of the stop file there fails each pass. Put the stop file and the list in the folder of `StateDirectory=`, and give the list mode 644.
- Write a new list to a temporary file in the same folder, then move it onto the old file. Thus a pass does not read half a list at any time.
- With an organization, the field `runnerGroup` is necessary. The field `github.url` has the default `https://api.github.com`.
- The field `github.apps` is optional. It gives [a GitHub App](#the-github-app) to an owner in place of the token of the environment.
- The document has one provider: the field `proxmox` or the field `folder`. Refer to [the folder provider and the rounds](#the-folder-provider-and-the-rounds).
- Each size of the settings has a template in `proxmox.sizes`. The field `proxmox.files` changes the two paths in the machine.
- A size can have the field `secondTemplate`. Refer to [the refresh of the template](../runner-dispatch/README.md#the-refresh-of-the-template).
- The field `proxmox.vmids` is optional, for example `{ "low": 9001, "high": 9099 }`. Each machine then gets a VMID of the range, and the provider does not touch a VM outside the range.
- The field `proxmox.memory` is optional. The value `false` stops the reads of the memory of the machines. Without the field, the token needs the privilege `VM.GuestAgent.FileRead` on the pool.
- The field `proxmox.macPrefix` is optional, for example `"02:72:64"`. Each machine then gets a fixed MAC address from its VMID, and a DHCP server gives the same VMID the same lease. Use it with `proxmox.vmids`. The token then also needs the privilege `VM.Config.Network` on the pool.
- The field `push` is optional. Refer to [the push of an alarm](#the-push-of-an-alarm).
- The field `probes` is optional. It starts a probe server of `@mark1russell7/service/http` on its port, with the default host `127.0.0.1`.
- The field `doubleStarts` is optional. It starts [the live count of the double starts](#the-live-count-of-the-double-starts).
- The field `slots` is optional. It limits the machines to [the slots that the host grants](#the-slots-that-the-host-grants).
- The field `status` is optional. It starts [the status host](#the-status-host) on its port, with the default host `127.0.0.1`. Its port is not the port of the probes.

#### The slots that the host grants

A host can share its memory between the machines and other work. With the field `slots`, the program reads a grant at each pass:

```json
"slots": { "file": "/run/runner-dispatch/slots.json" }
```

The file has the document `slot-grant/1`, for example `{ "format": "slot-grant/1", "epoch": 4, "seq": 17, "slots": 3 }`. Refer to [the rules of a grant](../runner-dispatch/README.md#the-slots-of-a-host).

- Write the new document to a temporary file in the same folder, then move it onto the old file.
- The field `slots` of `dispatcher.status` has the grant that the last pass followed and the count of the machines.
- The gauges `runner_dispatch.slot.granted` and `runner_dispatch.slot.used` have the same two counts. The counter `runner_dispatch.slot.reads` has the reads by kind.
- The event `runner_dispatch.slot` tells a new grant, a refused grant and the start of a silence.

A daemon of the host can also give a lease of the slots. Then there is no file, and the host knows when a slot is free again:

```json
"slots": { "lease": { "url": "http://10.0.0.4:4731/api", "box": "runner-dispatch", "slotMb": 8192, "state": "/var/lib/runner-dispatch/lease.json" } }
```

- At each pass, the program calls the procedure `resources.boxReport` of the host with the memory of its machines. The answer has the last order of the host.
- The field `box` is the name of the dispatcher at the host. Two dispatchers cannot have the same name.
- The field `slotMb` is the memory of one slot. It is not less than the memory of the largest size.
- The file `state` has the last order. The program writes it before it reports the order. Keep it in the folder of `StateDirectory=`.
- The token of the box is the secret `RUNNER_DISPATCH_SLOTS_TOKEN`. It goes only to an `https` URL, or to an `http` URL with a private address.
- While the host is silent, the program keeps its slots and takes no more. It also does this when the host refuses the report.
- The first pass after a start has no report, because the program does not know its spares yet.
- When a job takes the last slot, a spare of a different size can stay for some seconds. The report counts it.

The lease has these signals:

| Signal | Value |
| --- | --- |
| Counter `runner_dispatch.slot.lease.reports` | The reports by verdict of the host. A report with no answer has the verdict `silent`. |
| Histogram `runner_dispatch.slot.lease.duration` | The time of each report, in seconds. |
| Gauge `runner_dispatch.slot.lease.memory` | The `target` of the last order, the `limit` at this time and the memory `held` by the machines, in bytes. |
| Event `runner_dispatch.slot.lease` | A new life of the lease, an order of the host, and the first of equal refusals. |

Each report has a span in the trace of its pass.

#### The spares

With the field `settings.spares`, the dispatcher keeps started machines for the next jobs:

```json
"settings": { "format": "dispatch-settings/1", "prefix": "rd", "capacity": 4, "sizes": ["small"], "standard": "small", "spares": { "small": 1 } }
```

- Only Proxmox VE makes spares. Refer to [the rules of a spare](../runner-dispatch/README.md#the-spares).
- A spare uses the memory and the processors of its host while it waits. Thus start with one spare.
- The histogram `runner_dispatch.machine.start.duration` compares the two kinds of a start. The first kind comes from a spare, and the second kind is a new clone.

#### The claims of the jobs

Two dispatchers can serve one repository. With the field `claims`, a dispatcher asks one arbiter for each job before it makes a machine:

```json
"claims": { "url": "http://192.0.2.7:9470/api" }
```

The arbiter is a procedures host with the procedure `claims.take`. `claimsModule(arbiter)` gives this procedure, and `takeClaim` of the library is its rule. Refer to [the rules of a claim](../runner-dispatch/README.md#the-claims-of-the-jobs).

- Give the same URL to each dispatcher that serves the repository. A dispatcher with no field `claims` starts machines with no claim.
- An arbiter must keep its claims through a new start. `memoryArbiter` keeps them only in the process, thus use it only for a trial.
- The procedure writes and has no token. Bind the host of the arbiter to a private interface only.
- A request has a limit of 5 seconds, and of one half of the time `pass`.
- The histogram `runner_dispatch.claim.duration` has the requests by outcome: `granted`, `refused` and `silent`. Each call has a span.
- The event `runner_dispatch.claim` tells a refused claim, and the start and the end of a silence of the arbiter.
- When the arbiter is silent and jobs wait, the alarm `jobs.starved` starts after its time.

#### The secrets

The secrets come from the environment: `RUNNER_DISPATCH_GITHUB_TOKEN` and `RUNNER_DISPATCH_PROXMOX_TOKEN`. `readSecrets` names a variable in a problem, but not its value.
A program whose owners each have [a GitHub App](#the-github-app) needs no `RUNNER_DISPATCH_GITHUB_TOKEN`.
A program with the folder provider needs no token of Proxmox VE. A program with the field `push` also needs `RUNNER_DISPATCH_NTFY_TOPIC`.
A program with the field `slots.lease` also needs `RUNNER_DISPATCH_SLOTS_TOKEN`.

The command can also read each token from a file. The variable with the suffix `_FILE` gives the path of the file, for example `RUNNER_DISPATCH_GITHUB_TOKEN_FILE`:

- The command removes one line break at the end of the file.
- The variable and its `_FILE` variable cannot be set together.
- A problem names the variable and the path, but no text of the file.
- The command reads the file of the token of Proxmox VE only for a program with the Proxmox provider.

Thus a token stays out of the environment of the service. With systemd, give the file with `LoadCredential=`:

```ini
[Service]
DynamicUser=yes
StateDirectory=runner-dispatch
LoadCredential=github.token:/etc/runner-dispatch/github.token
LoadCredential=proxmox.token:/etc/runner-dispatch/proxmox.token
Environment=RUNNER_DISPATCH_GITHUB_TOKEN_FILE=%d/github.token
Environment=RUNNER_DISPATCH_PROXMOX_TOKEN_FILE=%d/proxmox.token
```

#### The GitHub App

A dispatcher can sign in to GitHub as a GitHub App. Each installation of an App has its own limit of calls. Thus the other clients of a user do not use the calls of the dispatcher. The token of the environment stays the default.

Each entry of the list `github.apps` is one installation, for one owner:

```json
{
  "github": {
    "apps": [
      { "owner": "octo", "app": 12, "installation": 34, "key": "/run/credentials/runner-dispatch.service/app.pem" },
      { "owner": "hexa", "app": 56, "installation": 78, "key": "/run/credentials/runner-dispatch.service/hexa.pem" }
    ]
  }
}
```

| Field | Value |
| --- | --- |
| `owner` | The user or the organization that has the installation |
| `app` | The id of the App, a number |
| `installation` | The id of the installation, a number |
| `key` | The absolute path of the file with the private key of the App. The document does not have the key |

- Each request goes with the credential of the owner in its path. An owner with no App uses the token of the environment.
- A list has a maximum of 16 Apps, and one App for each owner. An App for an owner with no served repository is a problem.
- Two dispatchers with the same installation share its limit. For a limit of its own, give each dispatcher its own App.

**The permissions.** Give the App these permissions and no other permission:

| Where the runner registers | Permission in the settings of the App | Level | Name in the check |
| --- | --- | --- | --- |
| A repository | Repository: Administration | Read and write | `administration: write` |
| A repository | Repository: Actions | Read-only | `actions: read` |
| A repository | Repository: Metadata | Read-only | `metadata: read` |
| An organization | Organization: Self-hosted runners | Read and write | `organization_self_hosted_runners: write` |
| An organization | Repository: Actions | Read-only | `actions: read` |
| An organization | Repository: Metadata | Read-only | `metadata: read` |

A repository of a personal account always uses the rows of a repository. The permission `Administration` can change and delete each repository of the installation, thus select only the served repositories.

**The steps to make the App:**

1. Open "Settings", "Developer settings", "GitHub Apps", "New GitHub App". For an organization, start from the settings of the organization.
2. Give the App a name and the URL of a page. Clear the box "Active" of the webhook, because the dispatcher gets no webhook.
3. Set the permissions of the table. Select no event.
4. Keep "Only on this account". An App for a second owner is then a second App, with its own entry.
5. Make the App, and write its "App ID" in the field `app`.
6. Select "Generate a private key". The browser saves a `.pem` file.
7. Select "Install App" and the account, then "Only select repositories" and the served repositories.
8. Read the URL of the page of the installation. The number at its end is the field `installation`.

**The steps to place the key:**

1. Move the `.pem` file to the host of the dispatcher, and delete each other copy.
2. Give the file only to its owner: `chown root:root` and `chmod 600`.
3. With systemd, add `LoadCredential=app.pem:/etc/runner-dispatch/app.pem` to the unit.
4. Write the path `/run/credentials/<unit>/app.pem` in the field `key`, because the document does not know the variable `%d`.
5. Start the command with `--check`.

The command refuses a key file when others than its owner have access to it. A file in the folder of the credentials of systemd can have a read right of its group. On Windows, the command does not examine the access.

**The token.** The program makes a JWT with the key, and gets a token of the installation for it:

- The token store of `polite-crawler/api` keeps the token. Requests at one time share one grant.
- A new token comes 60 s before the end of the old token, at the first request after that time.
- After an answer 401, the program drops the token, and it sends the request one more time with a new token. A second 401 is an error of the request.
- The JWT starts 60 s before the time of the host and ends after 9 minutes. A clock that is wrong by more than that gives a 401.
- No log line, span, metric or error text has the key, a JWT or a token.

**The stored answers.** An installation keeps its stored answers when its token changes. The next request sends the old `ETag` with the new token:

- When GitHub accepts the `ETag`, the answer is a 304, and it costs nothing.
- When GitHub gives another `ETag` for the new token, the answer is full. The client then stores it, and each list costs one call for each new token.
- The tests hold the two cases on a scripted server. No test measured which case GitHub has.

**The check.** With `--check`, the command writes one line `github-app` for each App:

```json
{ "event": "github-app", "check": { "owner": "octo", "app": 12, "installation": 34, "account": "octo", "repositories": "selected", "granted": [{ "name": "metadata", "level": "read" }], "missing": [{ "name": "administration", "level": "write" }, { "name": "actions", "level": "read" }], "pass": false, "problems": ["The installation does not have the permission administration: write.", "The installation does not have the permission actions: read."] } }
```

- The check also gives a problem for a suspended installation, for another account, and when GitHub gives no token.
- A problem gives the exit code 1. The command then does not continue with the check of the runner group.
- The check tells if the installation has all repositories or a selection. It does not compare the selection with the served repositories.

#### The preparation and the start

`prepareProgram` starts nothing. It does these steps:

1. With an organization, it checks the runner group before the first pass. A group that admits a repository with no service, or a public repository, stops the program.
2. It makes the client of GitHub, the source and the provider: the client of Proxmox VE with its transport, or the store of the folders.
3. It declares the service, and it examines the declaration with `lint` on a host with no platform of pods. A finding `violated` stops the program.

`runProgram` then starts the service. The program writes JSON lines: the check of the runner group, the findings of `lint`, each pass that changes something and each failure. No line has a token or a one-job configuration.

The transport of `src/transport.ts` sends each exchange with `httpRequest` of `@procedures/http`:

- It sends an exchange only to the origin of the URL of Proxmox VE. The host policy lets it reach only that host and port.
- It does not follow a redirect, thus the token goes to no other host.
- Give the certificate authority of the host to `NODE_EXTRA_CA_CERTS`.

## Two dispatchers for one repository

Two dispatchers can serve the same repositories and the same sizes, each on its own node of Proxmox VE. Each dispatcher counts the runners of the other dispatcher, and it does not remove them. A job usually gets one machine, but [two machines are possible](../runner-dispatch/README.md#the-other-dispatchers).

The first program has the field `settings.peers` only. It takes each job at once while it has capacity:

```json
{
  "format": "dispatcher-program/1",
  "rules": { "format": "trust-rules/1", "repositories": ["octo/app"], "events": ["push"], "actors": ["octo"] },
  "times": { "format": "machine-times/1", "make": 300, "register": 300, "idle": 120, "job": 3600, "retry": 5, "retryMax": 40, "pass": 20 },
  "settings": { "format": "dispatch-settings/1", "prefix": "rda", "capacity": 2, "sizes": ["small"], "standard": "small", "peers": ["rdb"] },
  "loop": { "sleep": 15, "bound": 3, "retry": 2, "retryMax": 10, "close": 0.5 },
  "profile": "daemon",
  "stop": "/var/lib/runner-dispatch/stop",
  "github": { "organization": "octo", "runnerGroup": 3 },
  "proxmox": {
    "url": "https://proxmox-a.example:8006",
    "pool": "runners-a",
    "sizes": { "small": { "node": "node-a", "template": 9000 } },
    "vmids": { "low": 9001, "high": 9099 }
  }
}
```

The second program has `settings.peers` and `settings.after`. It takes a job that waited for 30 s. Thus it takes the jobs above the capacity of the first dispatcher, and each job when the first dispatcher is down:

```json
{
  "format": "dispatcher-program/1",
  "rules": { "format": "trust-rules/1", "repositories": ["octo/app"], "events": ["push"], "actors": ["octo"] },
  "times": { "format": "machine-times/1", "make": 300, "register": 300, "idle": 120, "job": 3600, "retry": 5, "retryMax": 40, "pass": 20 },
  "settings": { "format": "dispatch-settings/1", "prefix": "rdb", "capacity": 2, "sizes": ["small"], "standard": "small", "peers": ["rda"], "after": 30 },
  "loop": { "sleep": 15, "bound": 3, "retry": 2, "retryMax": 10, "close": 0.5 },
  "profile": "daemon",
  "stop": "/var/lib/runner-dispatch/stop",
  "github": { "organization": "octo", "runnerGroup": 3 },
  "proxmox": {
    "url": "https://proxmox-b.example:8006",
    "pool": "runners-b",
    "sizes": { "small": { "node": "node-b", "template": 9100 } },
    "vmids": { "low": 9101, "high": 9199 }
  }
}
```

Obey these rules:

- Give each dispatcher its own prefix. The field `peers` of each dispatcher has the prefix of each other dispatcher.
- Give each dispatcher its own range in `proxmox.vmids`, with its templates outside each range. The program refuses `settings.peers` with Proxmox VE and no `proxmox.vmids`.
- Give each dispatcher its own pool in `proxmox.pool`, and give its token grants on this pool only. Then the token has no access to the machines of the other dispatcher.
- Give each dispatcher the same times `times.make` and `times.register`. A runner of a peer with no connection holds a job for their sum.
- With `proxmox.macPrefix`, give each dispatcher on one network its own prefix of the MAC addresses.
- Give each dispatcher the same names in `settings.sizes` and the same size `settings.standard`.
- Make `after` longer than the time `times.pass` of the first dispatcher. In the example, the time `pass` is 20 s.
- Update the two dispatchers to a version with these fields before you add the fields. An older version refuses the document.
- Do not use `after` with `--round`. A round starts with an empty memory, thus each job waits for the full time again.

[The other dispatchers](../runner-dispatch/README.md#the-other-dispatchers) tells how the plan counts the registrations, and its limits.

## The command line

The entry `src/bin.ts` is the command of the program:

```sh
export RUNNER_DISPATCH_GITHUB_TOKEN=...
export RUNNER_DISPATCH_PROXMOX_TOKEN=...
node src/bin.ts /etc/runner-dispatch/program.json --check
node src/bin.ts /etc/runner-dispatch/program.json
node src/bin.ts /etc/runner-dispatch/program.json --round
```

- With `--check`, the command prepares the program and writes its log lines. It then writes the line `{"event":"checked"}` and stops before the first pass.
- With `--check` and a GitHub App, the command compares the permissions of each installation with the program. Refer to [the GitHub App](#the-github-app).
- With `--check` and Proxmox VE, the command also compares the privileges of the token with the program. It writes the result in the line `privileges`.
- A missing privilege gives a problem and the exit code 1. An example is `proxmox.macPrefix` with no `VM.Config.Network` on the pool.
- The check reads the configuration of each template. Thus it also examines the privileges on the storage of its disks and on its bridge.
- With `--round`, the command does one round of passes, then it stops. Refer to [the folder provider and the rounds](#the-folder-provider-and-the-rounds).
- Without an option, the command starts the service. A `SIGTERM` or a `SIGINT` starts the shutdown of the service.
- The exit code 0 is a stop with no error, a check with no problem or a settled round. The exit code 1 is a problem, and 2 is a bad command.
- The exit code 3 is a round with no settled pass.
- Each log line goes to stdout as one line of JSON. Each problem goes to stderr, with each problem of the document and of the tokens together.
- The line `machine-measure` has the record of a machine at the end of its life, with its spans. The line `job-measure` has the record of a job at its end.
- The line `pass` has the report of a pass that changed something. With a first list, the record `first` of the report has the counts of the list.
- A new count of bad lines, or a new error of the read of the first list, also gives one line `pass`.
- The line `peer-measure` has the count of the jobs that a peer covers and the count of the jobs that wait for the time `after`. It comes at each change of a count, with a line `pass`.
- The line `partial-run-list` has one partial read of a list of runs. Its field `list.total` counts these reads from the start of the program.
- The line `partial-job-list` has one partial read of the list of the jobs of a run. Its field `list.total` counts these reads in the same way.

The command makes the ports of Node.js in `src/cli.ts`:

- `restGitHubApi` puts the GitHub API of the dispatcher on the REST client of `@procedures/gh`. The client sends a conditional request for a stored answer, and it keeps the limits of the rate of GitHub.
- `appGitHubApi` makes the GitHub API of one App: a client with the JWT, and a client with the token of the installation.
- The transport of `src/transport.ts` sends each exchange to Proxmox VE.
- `nodeFolderStore` of `src/folders.ts` is the store of the folder provider.
- `fileExists` examines the stop file. An error that is not `ENOENT` makes the pass fail, and the stop switch does not change.
- `readFirstList` reads the first list. It gives `null` for a file that is not there, and it gives each other error to the caller.
- Each line of each output goes through `redactSecrets` of `@mark1russell7/text/redact` with the tokens, and with each new JWT and token of an App. An error of the transport to GitHub loses its credential at once, because a later step can cut its text.

## The folder provider and the rounds

A program with the field `folder` in place of the field `proxmox` uses the folder provider of `@mark1russell7/runner-dispatch/folder`:

```json
"folder": { "root": "/var/lib/runner-dispatch/folders" }
```

- `nodeFolderStore` of `src/folders.ts` keeps one folder for each machine in the root folder.
- Each write goes through `writeFileAtomic` of `@procedures/fs/files`. A file gets the mode `0o600`, and a folder gets the mode `0o700`.
- The store refuses each name that is not the name of a folder of a machine.
- The program does not read `RUNNER_DISPATCH_PROXMOX_TOKEN`.

A starter on the same host starts the runner of each folder. The README of `@mark1russell7/runner-dispatch` has the rules of the starter.
The dispatcher and the starter share only the folders. Thus a job operates in a process with no token.

With `--round`, the command does passes until a pass is settled, then it stops. A settled pass has these properties:

- The pass read the stop switch, and the signal did not cut it.
- The pass made no step, adopted no machine and sent no request. No request failed.
- Each machine is in the state `asked`. It waits for its starter.
- No job waits for the time `after` of the settings.

Thus the next pass changes nothing until a different process acts. More about a round:

- A round does at most `ROUND_PASSES` (30) passes. The sleep of the loop comes between two passes.
- The line `{"event":"round"}` has the count of passes, the end and the count of failed passes. The end is `settled`, `bound` or `signal`.
- A new round adopts each machine of the folders, because the memory of a round ends with its process.
- A pass that adopts a machine is not settled. Thus a round after an earlier round does two passes, or more.

Thus a CI job can do a round with the token in one step, and start the runners in a later step with no secret.

## The starter

The entry `src/starter-bin.ts` is the command `runner-dispatch-starter`. It starts the runner program of each folder that waits, one at a time:

```sh
node src/starter-bin.ts /var/lib/runner-dispatch/folders --runner /opt/actions-runner \
  --check /opt/runner-dispatch/node_modules/@mark1russell7/runner-dispatch/build/cli/job-started.js
```

`startRunners` of `src/starter.ts` obeys the rules of the starter in the README of `@mark1russell7/runner-dispatch`:

- The command needs no token, and it reads no secret of the dispatcher.
- It writes `started` with the flag `wx`. Thus two starters do not start the same folder.
- It reads and removes `configuration` before the start.
- It stops a runner at the file `stop`, at the time `--deadline` or at a `SIGINT` or a `SIGTERM`.
- A stop sends `SIGINT` to the process group of the runner. After the time `--grace`, it sends `SIGKILL`.
- It writes `exited` after each end. The record `starter-exited/1` has the reason `end`, `start`, `stop`, `deadline` or `signal`.
- It starts one runner at a time, because one folder of the runner program holds one runner.

The environment of the runner program:

- The runner gets only `PATH`, `HOME`, `USER`, `LANG` and `TMPDIR` of the starter. Thus no secret of the starter goes to a job.
- The configuration goes in `ACTIONS_RUNNER_INPUT_JITCONFIG`, not in an argument. The list of processes shows each argument.
- The runner program removes that variable from its environment when it reads it.
- `ACTIONS_RUNNER_HOOK_JOB_STARTED` names a hook script in a temporary folder with the mode `0o700`.
- The hook script starts the check with fixed absolute paths. Thus a variable of a job cannot change the check or its settings.

Each line of stdout is one line of JSON: `started`, `output`, `exited`, `taken`, `problem` and the last line `starter`. Each line of the runner output goes through `redactSecrets`, with each configuration that the starter read.

The exit codes are 0 when no folder waits or after a signal, 1 for a problem and 2 for a bad command.

A limit: a starter that stops with no signal, as at a `SIGKILL`, leaves `started` with no `exited`. The runner can operate after that stop, because it leads its own process group. A later starter does not start that folder again, and the folder stays until an operator removes it.

## The summary of the measures

The entry `src/measures-bin.ts` reads the logs of the program and writes the summary `measure-summary/1` of `summarizeMeasures`:

```sh
node src/bin.ts /etc/runner-dispatch/program.json > dispatch.log
node src/measures-bin.ts dispatch.log --level 0.5 --level 0.95 > summary.json
```

- The command takes each line `machine-measure` and `job-measure` of each file. It does not use the lines of other events.
- A line that is not JSON, or a record with a wrong field, does not go into the summary. The command tells their count on stderr.
- A machine goes into the summary one time, and so does a job. Thus two logs of one program do not count a record two times.
- The summary goes to stdout as JSON. The levels are 0.5, 0.9 and 0.99 when the command has no option `--level`.
- The exit code 0 is a summary. The exit code 1 is a file that the command cannot read, and 2 is a bad command.

### The count of the double starts

With `--double-starts`, the command counts the jobs that had machines of two dispatchers at one time. Give it the logs of each dispatcher:

```sh
node src/measures-bin.ts --double-starts first.log second.log > double-starts.json
```

- The count `double-starts/1` of `countDoubleStarts` goes to stdout as JSON, in place of the summary.
- The count 0 is the correct value, and the exit code is 0.
- A count over 0 is an alert. The command writes a line `ALERT` on stderr, and the exit code is 3.
- A count with no join has no data, and the exit code is 4. The command tells the count of the dispatchers and the jobs on stderr.
- These logs give a count with no join: one log of one dispatcher, an empty or rotated log, and old lines with no job id.
- A timer of the host can start the command and send the alert from the exit code.

The procedure `measures.doubleStarts` gives the same count in one typed call of `@procedures/client`. Its input is the texts of the logs.

```ts
import { callerOf } from "@procedures/client";
import { DOUBLE_STARTS_PATH, measuresModule } from "./src/double-starts.ts";

const { starts } = await callerOf(measuresModule())([...DOUBLE_STARTS_PATH], { logs: [firstLog, secondLog] });
```

The output of the procedure has the field `joined`. Its value is `false` for a count with no join.

`observeDoubleStarts` adds two metrics to a meter of OpenTelemetry. The gauges give the last count at each collection.

- The gauge `runner_dispatch.double_starts` gives the count. It gives no value for a count with no join.
- The gauge `runner_dispatch.double_starts.dispatchers` gives the count of the dispatchers with a start. An alert on a value under 2 finds a count with no data.

### The comparison with runners that stay

A one-job machine is new for each job, and a runner that stays keeps its files. To compare the two, start the same workflow on the two kinds of runners for some days. Give each kind a label of its own. Then give the pages of the jobs to the command:

```sh
gh api "repos/octo/app/actions/runs/100/jobs?per_page=100" > 100.json
node src/measures-bin.ts --compare one-job,stays 100.json 101.json > comparison.json
```

- A pair is the first job of each kind with the same repository, commit, workflow and name.
- `wait` compares the time in the queue, and `run` compares the time on the runner. Each has the median of the difference in the pairs, with its 95% interval.
- The interval comes from draws of whole commits (`bootstrapClusters`), because the jobs of one commit are not independent. A difference under 0 tells that the one-job machines are faster.
- `run` uses only the pairs with two jobs that passed.
- `different` lists each pair with two different results. The good count is 0.
- `period` has the first and the last time that a job of a pair came into the queue. Thus it shows the days of the record.
- The exit code 4 tells that there is no pair.

A one-job machine comes from a spare or from a new clone. To compare the two apart, give the log of each dispatcher of the same days:

```sh
journalctl -u runner-dispatch -o cat --since "7 days ago" > dispatcher.log
node src/measures-bin.ts --compare one-job,stays --machines dispatcher.log 100.json 101.json > comparison.json
```

- `starts.spare` has the pairs whose machine came from a spare, and `starts.fresh` has the pairs whose machine was a new clone.
- Each of the two has `wait`, `run`, and the count `different` of the pairs with two different results.
- `starts.unknown` is the count of the pairs with an unknown start. The good count is 0.
- A start is unknown when the logs have no record of the machine. It is also unknown after a new start of the dispatcher during the life of the machine.

The procedure `measures.compareRunners` gives the same comparison in one typed call. Its input is the pages, the two labels and the optional texts `logs`.

### The machines that went away

The procedure `measures.lostMachines` gives each machine that went away in a run, with its probable cause and a text for a report. [The README of the library](../runner-dispatch/README.md#the-lost-machines) has the rules of the cause.

```ts
import { callerOf } from "@procedures/client";
import { measuresModule } from "./src/double-starts.ts";
import { LOST_MACHINES_PATH } from "./src/lost-machines.ts";

const { lost } = await callerOf(measuresModule())([...LOST_MACHINES_PATH], { pages: [page], memory: [{ job: "test", peakMb: 7374, limitMb: 6144 }] });
```

- The input `pages` has the pages of the jobs of one run.
- The input `memory` has the memory of the jobs from an earlier run. It is optional.
- The field `jobs` of the output is the count of the jobs that the procedure used. A value of 0 tells that the pages show nothing.

### The live count of the double starts

A program with the field `doubleStarts` counts the double starts while it operates. The field names the status host of each other dispatcher:

```json
"doubleStarts": { "peers": ["http://192.0.2.7:9465/api"] }
```

- Each dispatcher keeps the records of its last 512 starts in memory. The procedure `dispatcher.starts` gives them on the status host.
- After a pass, the program reads the starts of its peers, one time for each minute. A pass does not wait for the read.
- The field `doubleStarts` of `dispatcher.status` has the count and the dispatchers of the last read. The two gauges have the same values.
- The program writes a line `problem` for each new double start, and for each peer that gives no answer.
- A peer with no answer gives no starts. Then the gauge of the count gives no value, and the gauge of the dispatchers is under 2.
- The count compares wall times. Keep the clocks of the hosts in step, for example with NTP.
- The memory of the starts ends with the process. The logs keep each record, thus the command above gives the count of a longer time.

## The probe of a credential

The entry `src/probe-bin.ts` sends the requests of the dispatcher to GitHub with one real token. It measures four facts:

| Fact | The measure |
| --- | --- |
| The permissions of each request | The header `x-accepted-github-permissions` and the status of each request |
| The cost of an answer 304 | The count of the used requests before and after each conditional request |
| The labels of a one-job runner | The labels that GitHub gives to a new runner |
| The runner groups of the organization | Each group, and a probe group with the visibility `selected` |

```sh
export RUNNER_DISPATCH_GITHUB_TOKEN=...
node src/probe-bin.ts --repository octo/app
node src/probe-bin.ts --repository octo/app --organization octo --group
```

Do not write the token on the command line: the history of the shell keeps each command. Copy the token, and send it to stdin with `--token-stdin`. The option `--out` writes the record as UTF-8, with no redirect of the shell:

```powershell
# PowerShell
Get-Clipboard | node src/probe-bin.ts --token-stdin --repository octo/app --out probe.json
```

```sh
# Git Bash: node.exe, because the alias node of Git Bash starts winpty, and winpty refuses a redirect of stdin or stdout.
# cat reads the clipboard: a redirect of /dev/clipboard gives a program of Windows an empty stdin.
cat /dev/clipboard | node.exe src/probe-bin.ts --token-stdin --repository octo/app --out probe.json
```

- The probe makes one runner with the label `runner-dispatch-probe`, and removes it at once. No job names this label.
- The record keeps only the id of the runner. Thus the record has no one-job configuration and no token.
- With `--group`, the probe makes a runner group in the organization for the runner. It removes the runner first, then the group.
- A stop with Ctrl+C stops the steps, but the probe still removes its runner and its group.
- The record `github-probe/1` goes to stdout as JSON, or to the file of `--out`. The exit code 1 tells that a runner or a group stays on GitHub.
- With `--token-stdin`, a terminal on stdin is a mistake, and the probe stops before a request. A text with a space or two lines is not a token.
- When GitHub refuses the token with an answer 401, the probe stops after its first request, before it makes a runner or a group. It writes no record, and the exit code is 1.

The primary limit of a token is the limit of its user. Thus each other client of the user adds noise to the measure of an answer 304:

- The probe reads the rate two times, sends the list of runs, and sends the same list again with its `ETag`. Then it reads the rate again.
- A read of the rate costs nothing. Thus with no other client, the two reads are equal, and the first list adds 1.
- Each conditional request must add the same count, and the last read must be equal to the last conditional request.
- Else the measure has no read. Requests of another client in one gap of the sequence give no read, and not a wrong cost.
- The probe repeats a round with noise, at most 3 times. The field `rounds` of the record has the count.

The docs of GitHub do not fix the format of the header of the permissions. Thus the record keeps the text of the header, and also its sets. A semicolon separates two sets, and a comma separates two permissions of one set.

### The result of a run

A run on 2026-11-15 used a fine-grained token, one repository and its organization on the Free plan, with `--group`. Each of its 23 requests got the expected status, and the probe removed its runner and its group.

| Requests | Status | The permission that GitHub names |
| --- | --- | --- |
| The queued runs, one run and its jobs | 200 | `actions=read` |
| The repository | 200 | `metadata=read` |
| The runners and the runner groups of the organization | 200 | `organization_self_hosted_runners=read` |
| One group, its repositories and its runners, and one runner | 200 | `organization_self_hosted_runners=read` |
| A new runner group, and a new one-job runner | 201 | `organization_self_hosted_runners=write` |
| The removal of the runner, and the removal of the group | 204 | `organization_self_hosted_runners=write` |
| The rate | 200 | `allows_permissionless_access=true` |

Thus the fine-grained token of a dispatcher for an organization needs three permissions:

| Permission | Level | Where |
| --- | --- | --- |
| Actions | Read | Each served repository |
| Metadata | Read | Each served repository |
| Self-hosted runners | Read and write | The organization |

The run also gave these facts:

- An answer 304 costs nothing. Each of the 5 conditional requests added 0 to the count of the used requests, in one round with no noise.
- A one-job runner gets only the labels of the request, with the type `read-only`. GitHub added no default label, for example `self-hosted`.
- Thus a job gets a one-job runner only when its `runs-on` names a label of the request.
- Before the run, the organization had one runner group: `Default`, with the visibility `all`. This group does not admit public repositories.
- The Free plan permitted a new group with the visibility `selected`, and a one-job runner in this group. `checkRunnerGroup` found no problem in the group.

The header `x-ratelimit-used` had two series of values in this run:

- The requests of the repository, the reads of the rate and the new group counted in one series.
- The other requests of the runners and the groups of the organization counted in a second series.
- The probe does not tell the cause. The measure of an answer 304 uses requests of the first series only.

No run measured the path with no organization, where the runners are those of one repository.

## The drill of the provider

The command `pnpm --filter @runner-dispatch/dispatcher drill --this-node` tests the Proxmox provider on a real Proxmox VE. It runs as root on the node, and it needs a node with no VM.

**The command stops the API of its node.** It refuses a node that has a VM. Use it only on a test node, for example in a guest of a CI runner.

1. The command makes a small template. The template boots the kernel of the node with an initramfs that has only the guest agent of QEMU. It has an empty disk in the format `qcow2`, thus each machine is a linked clone.
2. The first cell makes a machine, waits until it operates, and removes it.
3. Each other cell stops the API in the middle of one request: the clone, the start or the delete. The provider gets no reply.
4. The API starts again after three passes. Then the cell removes each machine that the provider shows.
5. At the end, the command removes its token, its template and its pool. The storage `local` keeps the content type `images`.

A cell is good when no VM stays behind for 10 seconds. The list of the VMs comes from the files of the node, and not from the provider. A cell with a fault also needs the task of its cut request. The node must start this task before the API starts again.

| Field of a cell | The value |
| --- | --- |
| `cut` | The request that the cell cut, or `null` for the cell with no fault |
| `ok` | `true` for a good cell |
| `operatingMs`, `removedMs` | The time to an operating machine, and the time of the removal |
| `ended` | `false` when an error ended the cell. The drill then does no more cells |
| `stopped`, `reached`, `replied` | If the API stopped in the request, if the node started the task of the request, and if it sent its reply before the stop |
| `seen`, `left` | The VMIDs of the cell, and the VMIDs that stayed behind |
| `problems` | Each problem of the provider, one time |

The record has the format `proxmox-drill/1`, and it has no token. The exit code is 0 for a good drill, 1 for a bad cell or a problem, and 2 for a bad command. When the command cannot write its file, the record goes to stdout.

The drill is the procedure `proxmox.drill` of `@procedures/client`, and the command uses it in process. The status server does not serve it, because the drill is destructive. Each cell is a span with the name `runner_dispatch.drill.cell`, and its time is in the histogram `runner_dispatch.drill.cell.duration`. With `OTEL_EXPORTER_OTLP_ENDPOINT`, the command sends them over OTLP.

The drill stops only `pveproxy`, the service that answers on port 8006. The service that does the tasks goes on. Thus the drill does not test a node that loses a task in the middle.

## The tests

Tests start the service on the fake world of `@mark1russell7/runner-dispatch/testing`, with the fake clock of `@mark1russell7/service/testing`:

- A job of a trusted run ends, and the passes come at the times of the loop.
- A pass with a failed request makes the loop wait longer, with the jitter.
- The bound stops a pass, and that pass is a failure.
- A shutdown leaves the machine, and the next start adopts it. The job ends one time.
- The stop switch destroys each machine.
- The liveness fails when a pass does not end, and it recovers after the pass ends.
- `lint` gives no finding `violated` for the declaration with each profile.

Tests hold the program:

- `parseProgram` gives a problem for each bad field, and `readSecrets` gives no value of a secret in a problem.
- A runner group that admits too much stops the program before the declaration.
- A loop that the drain of the profile can cut gives a finding `violated`, and it stops the program.
- A program on a fake world, a fake GitHub and a fake Proxmox VE makes a machine for a job. The machine gets the one-job configuration, and no log line has it.
- The only machine goes to a run of the first list before an older run. A new bad line gives one log line, and only one.
- The two programs of [the two dispatchers](#two-dispatchers-for-one-repository) have no problem, and each names the prefix of the other.
- A change of the counts of the other dispatchers gives one line `peer-measure`, and a pass with no change gives no line.
- The probe server answers the liveness on its port, and the shutdown closes the port.
- The transport refuses another origin and a redirect, and it gives the reason phrase of an error.
- 17 changes of the checks of the program and the transport make the tests fail.

Tests hold the GitHub App of `src/app-credential.ts`, on a scripted server that examines each JWT with the public key:

- Requests at one time share one grant, and a new token comes before the end of the old token.
- A 401 gives one new token and one new request. A second 401 goes to the caller.
- A stored `ETag` gives a 304 after the token changes. On a server with an `ETag` for each token, the client stores the new answer.
- A wrong clock, a suspended installation, a cut and a bad answer each give a problem with no secret.
- `readKeyFile` refuses a file that others can read.

Tests hold the command line:

- `parseCommand` reads each form of the command, and it refuses each bad command with the exit code 2.
- These give the exit code 1: a file that the command cannot read, a file that is not JSON, and a bad document or token.
- A check writes the lines of the runner group and of the declaration, then the line `checked`. It starts nothing.
- An error text with a token, in each form, gets the mark `[secret]` in place of the token.
- A program on fakes makes a machine for a job, and a `SIGTERM` gives the exit code 0. No output has a token or a one-job configuration.
- A program with an App on fakes works for more than the life of a token. No output, span, metric or log record has a part of a credential.
- `restGitHubApi` sends the token, the user agent and the query, and it gives the stored answer for a 304.
- A pass with no change gets only answers 304, and its view does not change. A list that changes after a 304 shows its new job.
- When only page 2 of a list changes, the source joins the stored page 1 and the new page 2.
- After a refusal, the client sends nothing until the reset time. The program then makes the machine of the job that waited.
- A property test compares each view with a view of full answers, with refusals and a small store. No job is lost.
- `fileExists` gives `false` for a file that is not there, and it gives each other error to the caller.
- `readFirstList` gives the text of the file, and it gives `null` only for a file that is not there.
- A round with `--round` gives the exit code 0 when it is settled or at a `SIGTERM`, and 3 with no settled pass.
- A round with the folder provider needs no token of Proxmox VE. No output has the one-job configuration.

Tests hold the rounds and the folders:

- A round with no job ends after one pass. For a queued job, the first pass writes a folder, and the second pass is settled.
- A new round adopts the machine of an earlier round, and it makes no second machine.
- The folder of a runner that exited goes away in the next round.
- A round ends at its count of passes. A signal stops it before a pass or during a sleep.
- `nodeFolderStore` writes, reads, lists and removes in a temporary folder. It refuses a bad name and a stopped signal.
- `nodeFolderStore` makes a file only when the file is not there, and it removes one file of a folder.

Tests hold the starter:

- The starter writes `started` and removes `configuration` before the start. The configuration is in the environment of the runner.
- It starts one runner at a time, in the order of the names. It does not start a folder that a different starter took.
- The file `stop`, the deadline and the signal stop the runner, with `SIGINT` to its group, then `SIGKILL`.
- A failed start, an empty configuration and a failed request give the reason `start`. No log line has the configuration.
- The command gives the runner a clean environment and the hook of its folder. No output line has the configuration.

The shared fakes of the tests are in `src/fixtures.ts`.
