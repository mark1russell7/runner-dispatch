import {
  advance,
  due,
  MACHINE_STATES,
  startLife,
  waitOf,
  type MachineEvent,
  type MachineLife,
  type MachineState,
  type MachineTimes,
} from "./lifecycle.ts";
import { firstLineOf, type FirstEntry } from "./first-list.ts";
import { decide, type TrustRules } from "./policy.ts";
import type { MachineStatus, ProviderMachine, RepositoryView, SourceRunner } from "./ports.ts";
import { foldName, isId, runLabel, sameName, sameRun, type MachineRecord, type RunKey } from "./records.ts";
import { parseMachineName, parsePeerName, sizeOfLabels, type DispatchSettings } from "./settings.ts";

/** This record is one machine in the memory of the dispatcher: its record and the present point of its life. */
export interface DispatchLife {
  /** This field is the record of the machine. */
  readonly machine: MachineRecord;
  /** This field is the present point of the life of the machine. */
  readonly life: MachineLife;
}

/** This record counts the machines of one run that failed before a job, one after the other. */
export interface RunFailures {
  /** This field is the run. */
  readonly run: RunKey;
  /** This field is the count of the failures. */
  readonly count: number;
  /** This field is the time of the last failure, in milliseconds. */
  readonly at: number;
}

/** This record is one queued job in the memory of a dispatcher, with the time that the dispatcher saw it first. */
export interface QueuedJob {
  /** This field is the run of the job. */
  readonly run: RunKey;
  /** This field is the id of the job. */
  readonly jobId: number;
  /** This field is the time of the first pass that saw the job in the queue, in milliseconds. */
  readonly at: number;
}

/** This record is one runner registration of a peer in the memory of a dispatcher, with the time that the dispatcher saw it first. */
export interface PeerSight {
  /** This field is the key of the scope of the registration: a named scope, or the repository of the view. */
  readonly scope: string;
  /** This field is the id of the registration. */
  readonly runnerId: number;
  /** This field is the time of the first pass that saw the registration, in milliseconds. */
  readonly at: number;
}

/** This record is the memory of a dispatcher. A dispatcher that starts again has the empty memory. */
export interface DispatchState {
  /** This list has each machine that is not in the state `destroyed`. */
  readonly lives: readonly DispatchLife[];
  /** This list has the failures of each run that has some. */
  readonly failures: readonly RunFailures[];
  /** This optional list has each queued job of a trusted run. It is there only when the settings have the field `after`. */
  readonly queued?: readonly QueuedJob[];
  /** This optional list has each runner registration of a peer that the views show. It is there only when the settings have the field `peers`. */
  readonly peers?: readonly PeerSight[];
}

/** This value is the memory of a dispatcher that starts. */
export const EMPTY_STATE: DispatchState = Object.freeze({ lives: Object.freeze([]), failures: Object.freeze([]) });

/** This record is what the dispatcher saw of one repository in a pass. */
export interface RepositoryObservation {
  /** This field is the repository, as `owner/name`. */
  readonly repository: string;
  /** This field is the answer of the source. It is `null` when the source gave no answer. */
  readonly view: RepositoryView | null;
}

/** This record is what the dispatcher saw in one pass. A fact that it could not read is `null`. */
export interface Observation {
  /** This field is the time of the pass, in milliseconds of a clock that does not go back. */
  readonly now: number;
  /** This field is `true` when the stop switch is on. It is `null` when the dispatcher cannot read the switch. */
  readonly stopped: boolean | null;
  /** This list has one entry for each served repository. */
  readonly views: readonly RepositoryObservation[];
  /** This list has each machine of the provider. It is `null` when the provider gave no answer. */
  readonly machines: readonly ProviderMachine[] | null;
  /** This optional list has the good lines of the first list. Without it, no run goes first. */
  readonly first?: readonly FirstEntry[];
  /** This optional field is the count of the slots that the host grants. Without it, only the capacity of the settings is the limit. */
  readonly slots?: number;
  /** This optional list has the ids of the jobs that a different dispatcher has the claim of. Such a job gets no machine in the pass. */
  readonly claimed?: readonly number[];
}

/** This record has the documents that a dispatcher follows. */
export interface DispatchConfig {
  /** This field has the trust rules. */
  readonly rules: TrustRules;
  /** This field has the times of a machine. */
  readonly times: MachineTimes;
  /** This field has the settings of the dispatcher. */
  readonly settings: DispatchSettings;
}

/** This record is one transition of one machine, as a pass recorded it. */
export interface LifeStep {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the run of the machine. */
  readonly run: RunKey;
  /** This field is the state before the transition. */
  readonly from: MachineState;
  /** This field is the event. */
  readonly on: MachineEvent;
  /** This field is the state after the transition. */
  readonly to: MachineState;
  /** This field is the id of the transition in the document `MACHINE_LIFECYCLE`. */
  readonly transition: string;
  /** This field is the time of the transition, in milliseconds. */
  readonly at: number;
}

/** This record is one machine that the plan asks for. The pass gives it a name. */
export interface PlannedMake {
  /** This field is the run of the machine. */
  readonly run: RunKey;
  /** This field is the size class of the machine. */
  readonly size: string;
  /**
   * This optional field is the id of the queued job that the plan asks the machine for. The runner of the machine can take another job of the run.
   * The plan gives the jobs of a run to its machines in the order of the job ids. Thus two dispatchers that see one queue give the same ids.
   */
  readonly jobId?: number;
}

/** This record is one runner registration that the plan removes. */
export interface PlannedRemoval {
  /** This field is the repository of the registration. */
  readonly repository: string;
  /** This field is the id of the registration. */
  readonly runnerId: number;
  /** This field is the name of the runner. */
  readonly name: string;
}

/**
 * This type names the reason that queued jobs get no machine in a pass:
 *
 * - `trust`: the policy does not trust the run.
 * - `label`: the job names a label that the dispatcher does not serve.
 * - `stop`: the stop switch is on, or the dispatcher cannot read it.
 * - `provider`: the provider gave no list of its machines.
 * - `backoff`: a machine of the run failed, and the wait before the next request did not end.
 * - `capacity`: the dispatcher has its largest count of machines.
 * - `slots`: the dispatcher has a machine in each slot that the host grants, or it has no grant.
 * - `after`: the job did not wait for the time `after` of the settings.
 * - `claim`: a different dispatcher has the claim of the job.
 * - `arbiter`: the arbiter of the claims gave no answer.
 * - `leftover`: the pull request of the run is merged or closed, and other work waits.
 */
export type WaitReason = "trust" | "label" | "stop" | "provider" | "backoff" | "capacity" | "slots" | "after" | "claim" | "arbiter" | "leftover";

/** This record tells that queued jobs of a run get no machine in a pass. */
export interface PlannedWait {
  /** This field is the run of the jobs. */
  readonly run: RunKey;
  /** This field is the count of the jobs. */
  readonly jobs: number;
  /** This field names the reason. */
  readonly reason: WaitReason;
  /** This field tells the reason in sentences, for a log. */
  readonly text: string;
}

/** This record is one run that wants machines in a pass, with its rank in the order of the service. */
export interface WantedRun {
  /** This field is the run. */
  readonly run: RunKey;
  /** This field is the place of the run in the order. The run with the rank 1 is the first. */
  readonly rank: number;
  /** This field is the count of the machines that the run wants at the start of the order. */
  readonly jobs: number;
  /** This field is the number of the line of the first list that names the run. It is `null` when no line names it. */
  readonly line: number | null;
}

/** This record is the plan of one pass: the memory after the events, and the requests of the pass. */
export interface Plan {
  /** This field is the memory after the events of the pass. */
  readonly state: DispatchState;
  /** This list has each transition of the pass, in its sequence. */
  readonly steps: readonly LifeStep[];
  /** This list has the name of each machine that the provider has and the memory did not have. */
  readonly adopted: readonly string[];
  /** This list has the name of each machine that the pass asks the provider to destroy. */
  readonly destroys: readonly string[];
  /** This list has each runner registration that the pass removes. */
  readonly removals: readonly PlannedRemoval[];
  /** This list has each machine that the pass asks for. */
  readonly makes: readonly PlannedMake[];
  /** This list has the queued jobs that get no machine in this pass, with the reason. */
  readonly waits: readonly PlannedWait[];
  /** This list has each trusted run that wants a machine, in the order of the service. A run that must wait is also in it. */
  readonly wanted: readonly WantedRun[];
  /**
   * This optional field is the count of the queued jobs that a registration of a peer covers.
   * It is there only when the settings have the field `peers`.
   */
  readonly covered?: number;
}

/** This record has the text of each reason of a wait. The text of the reason `trust` comes from the refusals. */
export const WAIT_TEXT: Readonly<Record<Exclude<WaitReason, "trust">, string>> = Object.freeze({
  label: "The job names a label that is not the run label or a size of the settings.",
  stop: "The stop switch is on, or the dispatcher cannot read it.",
  provider: "The provider gave no list of its machines.",
  backoff: "A machine of the run failed before a job. The dispatcher waits before the next request.",
  capacity: "The dispatcher has its largest count of machines.",
  slots: "The dispatcher has a machine in each slot that the host grants, or it has no grant.",
  after: "The job did not wait for the time after of the settings yet.",
  claim: "A different dispatcher has the claim of the job.",
  arbiter: "The arbiter of the claims gave no answer. The dispatcher makes no machine without a claim.",
  leftover: "The pull request of the run is merged or closed. The run gets a machine when no other work waits.",
});

const WAITING: readonly MachineState[] = Object.freeze(["asked", "made", "registered"]);

/** This function gives the run of a machine. */
export function runOf(machine: MachineRecord): RunKey {
  return { repository: machine.repository, runId: machine.runId, runAttempt: machine.runAttempt };
}

/**
 * This function counts a transition in the failures of its run.
 * A machine fails before a job when the provider fails, the machine is lost, or its first two timers fire.
 * The start of a job ends the count of its run.
 *
 * @param failures - The failures before the transition
 * @param step - The transition
 * @returns The failures after the transition
 */
export function noteStep(failures: readonly RunFailures[], step: LifeStep): readonly RunFailures[] {
  const started = step.transition === "started";
  const late = step.transition === "make-late" || step.transition === "register-late";
  const broken = (step.transition === "failed" || step.transition === "lost") && step.from !== "busy";
  if (!started && !late && !broken) return failures;
  const rest = failures.filter((each) => !sameRun(each.run, step.run));
  if (started) return rest;
  const before = failures.find((each) => sameRun(each.run, step.run));
  return [...rest, { run: step.run, count: (before?.count ?? 0) + 1, at: step.at }];
}

interface Entry {
  readonly machine: MachineRecord;
  life: MachineLife;
  /** This field is true after a transition to the state done in this pass. The life then takes no more event in the pass. */
  ended: boolean;
}

interface Wanted {
  readonly run: RunKey;
  readonly size: string;
  /** This field is the number of the line of the first list that names the run, or `null`. */
  readonly line: number | null;
  /** This field is `true` for a run whose pull request is merged or closed, and that no line names. */
  readonly leftover: boolean;
  /** This field is the count of the machines that the jobs of the size want. */
  need: number;
  /** This field is the part of `need` for the jobs that did not wait for the time `after`. */
  readonly early: number;
  /** This list has the ids of the jobs of `need`: first the jobs that waited for the time `after`, then the others. */
  readonly ids: readonly number[];
}

/** This record counts the free registrations of the peers for one run: by size, and those whose size the source does not give. */
interface PeerCount {
  readonly sized: Map<string, number>;
  loose: number;
}

/**
 * This function counts the registrations of the peers for one run. A registration with a job is not in the count.
 * A registration whose labels name no size of the settings is not in the count: it is for jobs that this dispatcher does not serve.
 * A registration that is `late` is not in the count: its machine had its full time to connect the runner.
 */
function peersOf(runners: readonly SourceRunner[], run: RunKey, settings: DispatchSettings, late: (runner: SourceRunner) => boolean): PeerCount {
  const count: PeerCount = { sized: new Map(), loose: 0 };
  const seen = new Set<number>();
  for (const runner of runners) {
    if (runner.busy || seen.has(runner.runnerId)) continue;
    const named = parsePeerName(settings, runner.name);
    if (named?.runId !== run.runId || named.runAttempt !== run.runAttempt || late(runner)) continue;
    seen.add(runner.runnerId);
    const { labels } = runner;
    if (labels === undefined) {
      count.loose += 1;
      continue;
    }
    const size = settings.sizes.find((each) => labels.includes(each));
    if (size !== undefined) count.sized.set(size, (count.sized.get(size) ?? 0) + 1);
  }
  return count;
}

/**
 * This function gives the key of the scope of the runner registrations that an observation shows.
 * A view with no scope has the scope of its repository. The key of such a scope is not the key of a named scope.
 */
function scopeKey(observation: RepositoryObservation): string | null {
  if (observation.view === null) return null;
  const { scope } = observation.view;
  return typeof scope === "string" ? `scope ${scope}` : `repository ${foldName(observation.repository)}`;
}

/**
 * This function is the decision of one pass of the dispatcher. It reads the memory and the facts of the pass, and it has no effect.
 *
 * - It adopts each machine of the provider that the memory does not have. Thus a dispatcher that starts again finds each machine.
 * - It does not adopt a machine with the prefix of a peer. Such a machine is also not in the count of the capacity.
 * - It gives each life the events that the facts show, in the sequence of the document `MACHINE_LIFECYCLE`. A fact that is `null` gives no event.
 * - A machine goes to `done` when it stopped, the stop switch is on, the policy does not trust its run, or its timer fires.
 * - A machine that waits for a job goes to `done` when its run ended, or its runner has no registration.
 * - A run with a partial list of jobs ends no machine: the list can leave out a job that a runner does. Its machines get no `job.completed` and no `job.none`.
 * - It serves the runs that the first list names before the other runs, in the order of the lines. A later line waits until the runs of the line before it have their machines.
 * - A run whose pull request is merged or closed is the last in the order. It gets no machine while a job of a different run waits.
 *   A line of the first list lifts this rule. The rule ends no machine and cancels no run.
 * - It asks for one machine for each queued job of a trusted run that names the run label. The machines of the run that wait for a job decrease the count.
 * - A free registration of a peer also decreases the count. It ends no machine of this dispatcher: the peer can do the same, and the job then has no machine.
 * - A registration of a peer with no connection decreases the count only for the times `make` plus `register` after its first sight.
 *   Thus a peer that registered a runner and then stopped does not hold the job.
 * - With the time `after`, a job gets a machine only when the memory has it for this time. The machines that wait go to the oldest jobs.
 * - With the count `slots` of the host, it asks for no machine above this count. A machine above the count goes on to the end of its work.
 * - A job of the list `claimed` gets no machine. The machine of the other dispatcher and its registration count one time.
 * - It removes each runner registration of the dispatcher that has no job and no machine that works. It removes a registration of a scope one time.
 *
 * @param state - The memory of the dispatcher
 * @param seen - The facts of the pass
 * @param config - The trust rules, the times and the settings
 * @returns The plan
 * @throws RangeError when `parseMachineTimes` does not accept the times
 */
export function plan(state: DispatchState, seen: Observation, config: DispatchConfig): Plan {
  const { now } = seen;
  const { rules, times, settings } = config;
  const entries = new Map<string, Entry>();
  for (const each of state.lives) {
    if (!entries.has(each.machine.name)) entries.set(each.machine.name, { machine: each.machine, life: each.life, ended: false });
  }

  // A machine of the provider with no life in the memory starts a life. The facts then give its events.
  const adopted: string[] = [];
  const status = new Map<string, MachineStatus>();
  for (const listed of seen.machines ?? []) {
    const { name } = listed.machine;
    if (status.has(name) || parsePeerName(settings, name) !== null) continue;
    status.set(name, listed.status);
    if (!entries.has(name)) {
      entries.set(name, { machine: listed.machine, life: startLife(now), ended: false });
      adopted.push(name);
    }
  }

  const observed = (repository: string): RepositoryObservation | undefined =>
    seen.views.find((each) => sameName(each.repository, repository));
  const steps: LifeStep[] = [];
  const destroys: string[] = [];
  let failures = state.failures;
  const apply = (entry: Entry, event: MachineEvent): boolean => {
    const step = advance(entry.life, event, now);
    if (step === null) return false;
    const record: LifeStep = {
      machine: entry.machine.name,
      run: runOf(entry.machine),
      from: entry.life.state,
      on: event,
      to: step.life.state,
      transition: step.transition,
      at: now,
    };
    steps.push(record);
    failures = noteStep(failures, record);
    if (step.actions.includes("provider.destroy") && !destroys.includes(entry.machine.name)) destroys.push(entry.machine.name);
    entry.ended = entry.ended || step.life.state === "done";
    entry.life = step.life;
    return true;
  };

  for (const entry of entries.values()) {
    const { name } = entry.machine;
    const place = observed(entry.machine.repository);
    const view = place?.view ?? null;
    const run = view?.runs.find((each) => sameRun(entry.machine, each.run));
    const runner = view?.runners.find((each) => each.name === name);
    const jobs = (run?.jobs ?? []).filter((job) => job.runner === name);
    const named = jobs.length > 0;
    const working = jobs.some((job) => job.status === "in_progress");
    // A partial list can leave out the job that the runner does. Thus the machine stays until a full list, a timer or the provider ends it.
    const partial = run?.partial === true;
    // GitHub can give the name of the runner to a job before the job starts. Only a completed job ends the work of a runner.
    const finished = named && jobs.every((job) => job.status === "completed");
    const online = runner?.online === true;
    const busy = runner?.busy === true;
    const machine: MachineStatus | "absent" | "unknown" = seen.machines === null ? "unknown" : (status.get(name) ?? "absent");

    // The main path: the facts can show more than one step, because a pass can come after some reports.
    const shown = (state: MachineState): MachineEvent | null => {
      if (state === "asked") return machine === "operating" || online || busy || named ? "provider.made" : null;
      if (state === "made") return online || busy || named ? "runner.registered" : null;
      if (state === "registered") return busy || named ? "job.started" : null;
      if (state === "busy") return view !== null && !partial && !working && (finished || (!named && !busy)) ? "job.completed" : null;
      return null;
    };
    let event = shown(entry.life.state);
    while (event !== null && apply(entry, event)) event = shown(entry.life.state);

    const at = entry.life.state;
    if (entry.ended || at === "destroyed") continue;
    if (at === "done") {
      if (machine === "absent") apply(entry, "provider.destroyed");
      else {
        const timer = due(entry.life, now, times);
        if (timer !== null) apply(entry, timer);
      }
      continue;
    }
    const trusted = run === undefined ? null : decide(rules, run.run).trusted;
    if (machine === "absent" && at !== "asked") apply(entry, "provider.destroyed");
    else if (machine === "stopped") apply(entry, "provider.failed");
    else if (seen.stopped === true || place === undefined || trusted === false) apply(entry, "stop");
    // A runner with no registration gets no job: it did a job that the view does not show, or the source removed it.
    else if (at !== "busy" && view !== null && !partial && (run === undefined || runner === undefined)) apply(entry, "job.none");
    else {
      const timer = due(entry.life, now, times);
      if (timer !== null) apply(entry, timer);
    }
  }

  // The registrations of the peers that the views show, each with the time of its first sight.
  const sights = new Map<string, PeerSight>();
  const sightKey = (scope: string, runnerId: number): string => `${scope}\n${runnerId}`;
  const before = new Map((state.peers ?? []).map((each) => [sightKey(each.scope, each.runnerId), each]));
  const scopes = new Set<string>();
  for (const place of seen.views) {
    const scope = scopeKey(place);
    if (place.view === null || scope === null) continue;
    scopes.add(scope);
    for (const { runnerId, name } of place.view.runners) {
      const key = sightKey(scope, runnerId);
      if (!sights.has(key) && parsePeerName(settings, name) !== null) sights.set(key, before.get(key) ?? { scope, runnerId, at: now });
    }
  }
  // A registration of a scope that the pass did not see stays in the memory.
  const hidden = [...before.values()].filter((each) => !scopes.has(each.scope));
  const connectTime = (times.make + times.register) * 1000;

  // The queued jobs of each trusted run, against the machines of the run that wait for a job.
  const waits: PlannedWait[] = [];
  const wanted: Wanted[] = [];
  const counted = new Set<string>();
  const remembered: QueuedJob[] = [];
  const firstSeen = (run: RunKey, jobId: number): number =>
    state.queued?.find((each) => each.jobId === jobId && sameRun(each.run, run))?.at ?? now;
  let covered = 0;
  const claimed = new Set(seen.claimed ?? []);
  for (const place of seen.views) {
    const scope = scopeKey(place);
    if (place.view === null || scope === null) continue;
    const late = (runner: SourceRunner): boolean =>
      !runner.online && now - (sights.get(sightKey(scope, runner.runnerId))?.at ?? now) >= connectTime;
    for (const run of place.view.runs) {
      const record = run.run;
      if (!isId(record.runId) || !isId(record.runAttempt) || !sameName(record.repository, place.repository)) continue;
      const id = `${foldName(record.repository)} ${record.runId} ${record.runAttempt}`;
      if (counted.has(id)) continue;
      counted.add(id);
      const key: RunKey = { repository: record.repository, runId: record.runId, runAttempt: record.runAttempt };
      const label = runLabel(record);
      const jobs = run.jobs.filter((job) => sameRun(job, record) && job.status === "queued" && job.labels.includes(label));
      const group = [...entries.values()].filter((entry) => sameRun(entry.machine, record) && WAITING.includes(entry.life.state));
      if (jobs.length === 0 && group.length === 0) continue;
      const decision = decide(rules, record);
      if (!decision.trusted) {
        if (jobs.length > 0) {
          waits.push({ run: key, jobs: jobs.length, reason: "trust", text: decision.refusals.map((each) => each.text).join(" ") });
        }
        continue;
      }
      const line = firstLineOf(seen.first ?? [], record);
      const leftover = run.request === "closed" && line === null;
      const queued = new Map<string, QueuedJob[]>();
      let refused = 0;
      for (const job of jobs) {
        const size = sizeOfLabels(settings, label, job.labels);
        if (size === null) refused += 1;
        else {
          const at = firstSeen(key, job.jobId);
          const sight: QueuedJob = { run: key, jobId: job.jobId, at };
          remembered.push(sight);
          queued.set(size, [...(queued.get(size) ?? []), sight]);
        }
      }
      if (refused > 0) waits.push({ run: key, jobs: refused, reason: "label", text: WAIT_TEXT.label });
      const peers = peersOf(place.view.runners, key, settings, late);
      for (const size of new Set([...settings.sizes, ...group.map((entry) => entry.machine.size)])) {
        const waiting = group.filter((entry) => entry.machine.size === size);
        // The jobs of a run are in the order of their ids. The machines that wait and the registrations of the peers are for the first jobs.
        const starts = [...(queued.get(size) ?? [])].sort((a, b) => a.jobId - b.jobId);
        const short = starts.length - waiting.length;
        if (short > 0) {
          const sized = Math.min(short, peers.sized.get(size) ?? 0);
          const loose = Math.min(short - sized, peers.loose);
          peers.loose -= loose;
          covered += sized + loose;
          const left = short - sized - loose;
          // A registration of a peer can be for a claimed job. Thus the claims do not decrease the count a second time.
          const free = starts.filter((job) => !claimed.has(job.jobId));
          const need = Math.max(0, Math.min(left, free.length - waiting.length));
          if (left > need) waits.push({ run: key, jobs: left - need, reason: "claim", text: WAIT_TEXT.claim });
          // The machines that wait are for the jobs that came first. Thus the jobs with no machine are the newest jobs.
          const young = (job: QueuedJob): boolean => now - job.at < (settings.after ?? 0) * 1000;
          const early = free.filter(young).length;
          const rest = free.slice(free.length - need);
          const ids = [...rest.filter((job) => !young(job)), ...rest.filter(young)].map((job) => job.jobId);
          if (need > 0) wanted.push({ run: key, size, line, leftover, need, early: Math.min(need, early), ids });
        }
        // A partial list can leave out a queued job, so its run has no machine too many.
        if (short >= 0 || run.partial === true) continue;
        // More machines than jobs: the machines with no connected runner end first, the newest first.
        // A connected runner can have a job that the source does not show yet. Thus it waits for its timer.
        const spare = waiting
          .filter((entry) => entry.life.state !== "registered")
          .sort(
            (a, b) =>
              MACHINE_STATES.indexOf(a.life.state) - MACHINE_STATES.indexOf(b.life.state) ||
              b.life.at - a.life.at ||
              (a.machine.name < b.machine.name ? 1 : -1),
          );
        for (const entry of spare.slice(0, -short)) apply(entry, "job.none");
      }
    }
  }

  // The requests for machines, to the capacity. Each line of the first list is one group, and the other runs are the next group.
  // The runs whose pull request is merged or closed are the last group.
  // A group gets its machines before the next group. The runs of one group get one machine each in turn.
  const block = (run: RunKey): "stop" | "provider" | "backoff" | null => {
    if (seen.stopped !== false) return "stop";
    if (seen.machines === null) return "provider";
    const failed = failures.find((each) => sameRun(each.run, run));
    const wait = failed === undefined ? null : waitOf("done", times, failed.count - 1);
    return failed !== undefined && wait !== null && now - failed.at < wait.low ? "backoff" : null;
  };
  const order = (size: string): number => settings.sizes.indexOf(size);
  const groupOf = (each: Wanted): number => each.line ?? (each.leftover ? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER - 1);
  wanted.sort(
    (a, b) =>
      groupOf(a) - groupOf(b) ||
      a.run.runId - b.run.runId ||
      a.run.runAttempt - b.run.runAttempt ||
      order(a.size) - order(b.size) ||
      (foldName(a.run.repository) < foldName(b.run.repository) ? -1 : 1),
  );
  const ranks: WantedRun[] = [];
  for (const { run, line, need } of wanted) {
    const at = ranks.findIndex((each) => sameRun(each.run, run));
    const known = ranks[at];
    if (known === undefined) ranks.push({ run, rank: ranks.length + 1, jobs: need, line });
    else ranks[at] = { ...known, jobs: known.jobs + need };
  }
  const open: Wanted[] = [];
  /** This value is `true` when a job of a run that is not a leftover gets no machine in this pass. */
  let otherWork = false;
  for (const each of wanted) {
    const reason = block(each.run);
    if (!each.leftover && (reason !== null || each.early > 0)) otherWork = true;
    if (reason !== null) {
      waits.push({ run: each.run, jobs: each.need, reason, text: WAIT_TEXT[reason] });
      continue;
    }
    if (each.early > 0) waits.push({ run: each.run, jobs: each.early, reason: "after", text: WAIT_TEXT.after });
    if (each.need > each.early) open.push({ ...each, need: each.need - each.early, ids: each.ids.slice(0, each.need - each.early) });
  }
  const makes: PlannedMake[] = [];
  const most = Math.min(settings.capacity, seen.slots ?? settings.capacity);
  let room = most - [...entries.values()].filter((entry) => entry.life.state !== "destroyed").length;
  for (const group of new Set(open.map(groupOf))) {
    const members = open.filter((each) => groupOf(each) === group);
    // The leftovers are the last group. Thus each group before them has its machines, or its jobs wait for room.
    if (members[0]?.leftover === true && otherWork) break;
    for (let turn = true; turn && room > 0; ) {
      turn = false;
      for (const each of members) {
        if (each.need === 0 || room <= 0) continue;
        const jobId = each.ids[each.ids.length - each.need];
        makes.push({ run: each.run, size: each.size, ...(jobId === undefined ? {} : { jobId }) });
        each.need -= 1;
        room -= 1;
        turn = true;
      }
    }
    if (members.some((each) => !each.leftover && each.need > 0)) otherWork = true;
  }
  for (const each of open) {
    const reason = each.leftover && otherWork ? "leftover" : most < settings.capacity ? "slots" : "capacity";
    if (each.need > 0) waits.push({ run: each.run, jobs: each.need, reason, text: WAIT_TEXT[reason] });
  }

  // A registration of this dispatcher with no job is removed when its machine has no more work, or is not there.
  // The views of the repositories of one organization show the same registrations. The plan examines each registration of a scope one time.
  // A registration is the registration of the machine with its name when the scope of the machine is the scope of the registration.
  // The scope of a repository is its own scope, or a named scope that only its view tells. Thus the plan keeps a registration of a named scope
  // when the pass did not see the repository of its machine.
  const removals: PlannedRemoval[] = [];
  const examined = new Set<string>();
  for (const place of seen.views) {
    const scope = scopeKey(place);
    if (place.view === null || scope === null) continue;
    const named = typeof place.view.scope === "string";
    for (const runner of place.view.runners) {
      if (runner.busy || parseMachineName(settings.prefix, runner.name) === null) continue;
      const key = `${scope}\n${runner.runnerId}`;
      if (examined.has(key)) continue;
      examined.add(key);
      const entry = entries.get(runner.name);
      const home = entry === undefined ? undefined : observed(entry.machine.repository);
      const homeScope = home === undefined ? null : scopeKey(home);
      if (entry !== undefined && homeScope === null && named) continue;
      const same = homeScope === null ? sameName(entry?.machine.repository, place.repository) : homeScope === scope;
      const own = entry !== undefined && same ? entry : undefined;
      const gone = own === undefined ? seen.machines !== null : own.life.state === "done" || own.life.state === "destroyed";
      if (gone) removals.push({ repository: place.repository, runnerId: runner.runnerId, name: runner.name });
    }
  }

  // The count of a run ends with the run.
  failures = failures.filter((each) => {
    const place = observed(each.run.repository);
    if (place === undefined) return false;
    return place.view === null || place.view.runs.some((run) => sameRun(each.run, run.run));
  });

  // A job that is not in the queue leaves the memory. A job of a repository that the pass did not see stays.
  // A job that a partial list leaves out also stays, so its time does not start again.
  const unseen = (state.queued ?? []).filter((each) => {
    const view = observed(each.run.repository)?.view;
    const run = view?.runs.find((shown) => sameRun(each.run, shown.run));
    return view === null || (run?.partial === true && !run.jobs.some((job) => job.jobId === each.jobId));
  });
  const memory = {
    ...(settings.after === undefined ? {} : { queued: [...unseen, ...remembered] }),
    ...(settings.peers === undefined ? {} : { peers: [...hidden, ...sights.values()] }),
  };

  const lives: DispatchLife[] = [];
  for (const entry of entries.values()) {
    if (entry.life.state !== "destroyed") lives.push({ machine: entry.machine, life: entry.life });
  }
  return {
    state: { lives, failures, ...memory },
    steps,
    adopted,
    destroys,
    removals,
    makes,
    waits,
    wanted: ranks,
    ...(settings.peers === undefined ? {} : { covered }),
  };
}
