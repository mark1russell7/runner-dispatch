import { claimSeconds, readClaimAnswer, type ClaimAnswer, type ClaimAsk, type ClaimRequest } from "./claims.ts";
import { parseFirstList, type FirstList } from "./first-list.ts";
import { advance, startLife, waitOf, type MachineTimes } from "./lifecycle.ts";
import {
  noteStep,
  plan,
  runOf,
  EMPTY_STATE,
  WAIT_TEXT,
  type DispatchLife,
  type DispatchState,
  type LifeStep,
  type PlannedMake,
  type PlannedRemoval,
  type PlannedWait,
  type RepositoryObservation,
  type WantedRun,
} from "./plan.ts";
import { parseTrustRules, rulesOfEvent, show, TRUST_RULES_FORMAT, type TrustRules } from "./policy.ts";
import { sendInSpan, noteAnswer, repositoryAttributes, REQUEST_ATTRIBUTES, runAttributes } from "./request-span.ts";
import type { JobSource, JobStatus, MachineProvider, ProviderMachine, SpareCount, StopSignal, Traffic, ViewAnswer, ViewRequest } from "./ports.ts";
import { runLabel, sameName, sameRun, type MachineRecord, type RunKey, type RunRecord } from "./records.ts";
import { machineName, parsePeerName, runnerLabels, settingsProblems, type DispatchSettings } from "./settings.ts";
import { compareGrant, parseSlotGrant, SLOT_GRANT_FORMAT, type SlotGrant, type SlotRead, type SlotReport } from "./slots.ts";
import { statusOf, type DispatchStatus, type LastPass } from "./status.ts";

/** This record has the parts of a dispatcher: its documents, its two ports, its clock and its stop switch. */
export interface DispatcherOptions<Signal extends StopSignal = StopSignal> {
  /** This field has the trust rules. */
  readonly rules: TrustRules;
  /** This field has the times of a machine. */
  readonly times: MachineTimes;
  /** This field has the settings of the dispatcher. */
  readonly settings: DispatchSettings;
  /** This field is the source of the jobs. */
  readonly source: JobSource<Signal>;
  /** This field is the provider of the machines. */
  readonly provider: MachineProvider<Signal>;
  /** This function gives the time, in milliseconds of a clock that does not go back. */
  readonly now: () => number;
  /**
   * This optional function gives the wall time, in milliseconds of the Unix epoch. The clock of `now` starts at a different time in each process.
   * With the wall time, a record of a machine tells when its times were, thus the records of two dispatchers have one clock.
   */
  readonly wall?: (() => number) | undefined;
  /** This function gives the last part of the name of a new machine: 8 digits of base 16, different at each use. */
  readonly suffix: () => string;
  /** This function reads the stop switch. It gives `true` when the switch is on. It gets the signal of the pass, as each port does. */
  readonly stopped: (signal: Signal) => boolean | Promise<boolean>;
  /**
   * This optional function reads the text of the first list at the path `firstFile` of the settings. It gives `null` when the file is not there.
   * The dispatcher uses it at each pass, and only when the settings have the field `firstFile`.
   */
  readonly firstList?: ((path: string, signal: Signal) => string | null | Promise<string | null>) | undefined;
  /**
   * This optional function reads the grant of the host of the machines. It throws when the host gives no grant.
   * With it, the dispatcher makes a machine only in a slot of the newest grant that it read. The capacity of the settings stays a limit.
   *
   * The argument `used` is the count of the machines at this time, with the spares. A lease reports it to its host.
   * It is `null` when the pass read no list of the provider, or when the dispatcher does not know its spares yet.
   */
  readonly slots?: ((signal: Signal, used: number | null) => SlotGrant | Promise<SlotGrant>) | undefined;
  /**
   * This optional function asks the arbiter for the claim of one job. It throws when the arbiter gives no answer.
   * With it, the dispatcher makes a machine only for a job that it has the claim of. Without an answer, it makes no machine.
   * Give the function a time limit that is shorter than the time `pass` of a machine.
   */
  readonly claim?: ((request: ClaimRequest, signal: Signal) => ClaimAnswer | Promise<ClaimAnswer>) | undefined;
}

/** This type names a request of a pass. */
export type PassRequest = "stop-switch" | "machines" | "view" | "destroy" | "remove" | "claim" | "register" | "make" | "spares";

/** This record is one request of a pass that failed. */
export interface PassFailure {
  /** This field names the request. */
  readonly request: PassRequest;
  /** This field is the repository, the machine or the run label of the request. */
  readonly target: string;
  /** This field tells the reason, for a log. It does not have the one-job configuration of a runner. */
  readonly text: string;
}

/** This record is one job of a view of a pass, with its status and its runner. */
export interface JobSight {
  /** This field is the repository of the job, as `owner/name`. */
  readonly repository: string;
  /** This field is the id of the run of the job. */
  readonly runId: number;
  /** This field is the number of the try of the run. */
  readonly runAttempt: number;
  /** This field is the id of the job. */
  readonly jobId: number;
  /** This field is the status of the job. */
  readonly status: JobStatus;
  /** This field is the name of the runner that has the job. It is `null` when no runner has it. */
  readonly runner: string | null;
  /** This optional field is the name of the job in its workflow. A source that does not give the name does not give it. */
  readonly name?: string;
}

/** This record is one read of the memory of one machine in a pass. */
export interface MemoryRead {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the memory in use in the guest at the read, in MiB. */
  readonly guestMb: number;
}

/** This record is one read of the memory of one machine on its host in a pass. */
export interface HostMemoryRead {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the memory that the machine used on its host at the read, in MiB. */
  readonly hostMb: number;
}

/** This record is the network traffic of one machine since its start, as a read of the provider showed it. */
export interface MachineTraffic extends Traffic {
  /** This field is the name of the machine. */
  readonly machine: string;
}

/** This record tells what the provider knows of the first address of one machine. */
export interface MachineAddress {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the time from the start of the machine to its first IPv4 address, in seconds. It is `null` when the machine has no address. */
  readonly seconds: number | null;
}

/** This record is the time of the request for one machine. */
export interface MachineAsk {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the time of the request, in milliseconds. */
  readonly at: number;
  /** This optional field is the id of the queued job that the plan asked the machine for. */
  readonly jobId?: number;
}

/** This record tells what one pass did with the first list. */
export interface FirstReport {
  /** This field is the count of the runs that a line names and that wanted a machine in the pass. */
  readonly runs: number;
  /** This field is the count of the machines that the pass made for these runs. */
  readonly made: number;
  /** This field is a counter: the count of the machines that the dispatcher made for such runs from its start. */
  readonly total: number;
  /** This field is the count of the bad lines. The pass skipped them. */
  readonly bad: number;
  /** This field tells why the pass could not read the list, or it is `null`. The pass then has no first list, and it does not fail. */
  readonly error: string | null;
}

/** This record counts the queued jobs of one pass that get no machine because of the other dispatchers. */
export interface PeerReport {
  /** This field is the count of the jobs that a free registration of a peer covers. */
  readonly covered: number;
  /** This field is the count of the jobs that wait for the time `after` of the settings. */
  readonly after: number;
}

/** This record tells what one pass did with the spares. */
export interface SpareReport extends SpareCount {
  /** This field is the count of the spares that the pass asked for. It is less than the count of the settings when too few slots are free. */
  readonly wanted: number;
  /** This list has the name of each machine that the provider made from a spare. */
  readonly machines: readonly string[];
}

/** This record tells what one pass of the dispatcher saw and did. It has no one-job configuration. */
export interface PassReport {
  /** This field is the time of the pass, in milliseconds. The reads of the pass start at this time, and the plan uses it. */
  readonly at: number;
  /** This field is the time at the end of the reads of the pass, in milliseconds. The facts of the pass are from a time from `at` to `read`. */
  readonly read: number;
  /** This optional field is the wall time at the time 0 of the clock of the dispatcher, in milliseconds of the Unix epoch. It is there only with `wall` in the options. */
  readonly epoch?: number;
  /** This field is `true` when the pass read the machines of the provider. */
  readonly listed: boolean;
  /** This list has each repository that the pass read the view of. */
  readonly viewed: readonly string[];
  /** This list has each job of the views of the pass. */
  readonly jobs: readonly JobSight[];
  /**
   * This optional list has each run whose list of jobs was partial. A job of such a run can be missing from `jobs`.
   * It is there only when the pass read such a list.
   */
  readonly partial?: readonly RunKey[];
  /** This optional list has each read of the memory of a machine in the list of the provider. A report with no read does not have it. */
  readonly memory?: readonly MemoryRead[];
  /** This optional list has the memory of each machine on its host. It is there only when the provider read one. */
  readonly hostMemory?: readonly HostMemoryRead[];
  /** This list has the time of the request for each machine of `made`. */
  readonly asked: readonly MachineAsk[];
  /** This optional list has the address of each machine that the provider read. It is there only when the provider read one. */
  readonly addresses?: readonly MachineAddress[];
  /** This optional list has the network traffic of each machine that the provider read. It is there only when the provider read one. */
  readonly traffic?: readonly MachineTraffic[];
  /** This field is `true` when the stop switch was on. It is `null` when the pass could not read the switch. */
  readonly stopped: boolean | null;
  /** This list has each transition of the pass, in its sequence. */
  readonly steps: readonly LifeStep[];
  /** This list has the name of each machine that the provider had and the memory did not have. */
  readonly adopted: readonly string[];
  /** This list has the name of each machine that the pass asked the provider to destroy. */
  readonly destroys: readonly string[];
  /** This list has each runner registration that the pass asked the source to remove. */
  readonly removals: readonly PlannedRemoval[];
  /** This list has each machine that the pass asked the provider to make. */
  readonly made: readonly MachineRecord[];
  /** This list has the queued jobs that got no machine in the pass, with the reason. */
  readonly waits: readonly PlannedWait[];
  /** This optional list has the rank of each run that wanted a machine. Each report of `createDispatcher` has it. */
  readonly wanted?: readonly WantedRun[];
  /** This optional field tells what the pass did with the first list. It is there only when the settings have the field `firstFile`. */
  readonly first?: FirstReport;
  /** This optional field counts the jobs of the other dispatchers. It is there only when the settings have the field `peers` or `after`. */
  readonly peers?: PeerReport;
  /** This optional field tells what the pass did with the grant of the host. It is there only with `slots` in the options. */
  readonly slots?: SlotReport;
  /** This optional list has each request for a claim of the pass. It is there only with `claim` in the options. */
  readonly claims?: readonly ClaimAsk[];
  /** This optional field counts the spares. It is there only when the settings have the field `spares`, or when a spare is there. */
  readonly spares?: SpareReport;
  /** This list has each request that failed. */
  readonly failures: readonly PassFailure[];
  /** This list has each machine of the memory after the pass. */
  readonly lives: readonly DispatchLife[];
  /** This field is `true` when the signal stopped the pass, and a request of the plan did not start. */
  readonly cut: boolean;
}

/** This type is a dispatcher: its loop is a sequence of passes. */
export interface Dispatcher<Signal extends StopSignal = StopSignal> {
  /**
   * This method does one pass. It reads the stop switch, the provider and the source, and it makes the plan.
   * Then it sends the requests of the plan: it destroys machines, removes registrations and makes machines.
   * A request that fails is in the report: the method does not throw for it, and the next pass tries again.
   * The method throws when a pass before it did not end.
   */
  pass(signal: Signal): Promise<PassReport>;
  /** This method gives the memory of the dispatcher. */
  state(): DispatchState;
  /**
   * This method gives the status of the dispatcher: each runner machine, its job and the trust rule of its run.
   * The status also has the jobs that wait or are held.
   * It reads the memory and the last pass that ended. It sends no request and changes nothing.
   */
  status(): DispatchStatus;
}

const REDACTED = "[configuration]";

/** This function tells the reason of a failed request. It removes a one-job configuration from the text. */
const reasonOf = (error: unknown, secret?: string): string => {
  const raw = error instanceof Error ? error.message : error;
  if (typeof raw !== "string") return "The request failed with a value that is not an error.";
  return show(secret === undefined || secret.length === 0 ? raw : raw.split(secret).join(REDACTED));
};

/**
 * This function gives an error with no one-job configuration in its text. An error without the configuration stays the same error.
 * The span of a request records the message and the stack of its error, thus the text must have no secret before that.
 */
const withoutSecret = (error: unknown, secret: string): unknown => {
  if (secret.length === 0) return error;
  if (typeof error === "string") return error.split(secret).join(REDACTED);
  if (!(error instanceof Error) || !`${error.name} ${error.message} ${error.stack ?? ""}`.includes(secret)) return error;
  return new Error(error.message.split(secret).join(REDACTED));
};

/**
 * This function gives one answer for each request of a pass. It uses `views` of the source when the source has it.
 * Then a throw or a count of answers that is not the count of the requests is the failure of each view.
 * Without `views`, it asks `view` for each repository at the same time.
 */
async function viewsOf<Signal extends StopSignal>(source: JobSource<Signal>, requests: readonly ViewRequest[], signal: Signal): Promise<readonly ViewAnswer[]> {
  if (source.views !== undefined) {
    let answers: readonly ViewAnswer[];
    try {
      answers = await source.views(requests, signal);
    } catch (error) {
      return requests.map(() => ({ ok: false, error }));
    }
    if (Array.isArray(answers) && answers.length === requests.length && answers.every((answer) => typeof answer?.ok === "boolean")) return answers;
    const error = new Error(
      Array.isArray(answers)
        ? `The source gave ${String(answers.length)} answers for ${String(requests.length)} views, or an answer of a wrong shape.`
        : "The answer of the source to the views is not a list.",
    );
    return requests.map(() => ({ ok: false, error }));
  }
  return Promise.all(
    requests.map(async ({ repository, runs }): Promise<ViewAnswer> => {
      try {
        return { ok: true, view: await source.view(repository, runs, signal) };
      } catch (error) {
        return { ok: false, error };
      }
    }),
  );
}

/**
 * This function makes a dispatcher. The dispatcher keeps its memory only in the process.
 * A dispatcher that starts again finds each machine in the list of the provider.
 *
 * @param options - The documents, the two ports, the clock, the stop switch and the reader of the first list
 * @returns The dispatcher
 * @throws RangeError when the trust rules, the times or the settings are not valid, or when `firstFile` has no reader `firstList`
 */
export function createDispatcher<Signal extends StopSignal = StopSignal>(options: DispatcherOptions<Signal>): Dispatcher<Signal> {
  const { rules, times, settings, source, provider } = options;
  const parsed = parseTrustRules({
    format: TRUST_RULES_FORMAT,
    repositories: rules.repositories,
    events: rules.events,
    actors: rules.actors,
  });
  if (!parsed.ok) throw new RangeError(`The trust rules of the dispatcher are not valid. ${parsed.problems.join(" ")}`);
  const problems = settingsProblems(settings);
  if (problems.length > 0) throw new RangeError(`The settings of the dispatcher are not valid. ${problems.join(" ")}`);
  const { firstFile } = settings;
  const readFirst = options.firstList;
  if (firstFile !== undefined && readFirst === undefined) {
    throw new RangeError("The settings of the dispatcher have the field firstFile, but the options have no function firstList.");
  }
  if (settings.spares !== undefined && provider.spares === undefined) {
    throw new RangeError("The settings of the dispatcher have the field spares, but the provider has no method spares.");
  }
  waitOf("asked", times);

  let state: DispatchState = EMPTY_STATE;
  let last: LastPass | null = null;
  let running = false;
  let firstTotal = 0;
  let held: SlotGrant | null = null;
  let counted = false;
  let spare: SpareCount = { ready: 0, total: 0 };
  /** This value is `false` until the provider told its spares. A dispatcher that starts again can have spares of its last life. */
  let sparesKnown = provider.spares === undefined;
  /** This map has the end of each claim of a different dispatcher that the arbiter told, by the id of the job. */
  const others = new Map<number, number>();

  /** This function reads the first list. A list that it cannot read is an empty list with its error: the order is a wish, and it must not stop a pass. */
  const firstOf = async (signal: Signal): Promise<FirstList & { readonly error: string | null }> => {
    if (firstFile === undefined || readFirst === undefined) return { entries: [], bad: 0, error: null };
    try {
      const text: unknown = await readFirst(firstFile, signal);
      if (text === null) return { entries: [], bad: 0, error: null };
      if (typeof text !== "string") throw new TypeError("The first list is not a text.");
      return { ...parseFirstList(text), error: null };
    } catch (error) {
      return { entries: [], bad: 0, error: reasonOf(error) };
    }
  };

  /** This function counts the machines and the spares, or it gives `null` when no pass read the list of the provider. A spare uses the memory of the host also. */
  const usedSlots = (): number | null => (counted && sparesKnown ? state.lives.length + spare.total : null);

  /**
   * This function counts the machines of the memory, the machines of the list and the spares. After a restart, the memory has no machine before the plan.
   * It gives `null` for a pass with no list, because a count that is too small gives a slot back while its machine operates.
   */
  const heldSlots = (machines: readonly ProviderMachine[] | null): number | null => {
    if (machines === null || !sparesKnown) return null;
    const own = machines.map((each) => each.machine.name).filter((name) => parsePeerName(settings, name) === null);
    return new Set([...state.lives.map((each) => each.machine.name), ...own]).size + spare.total;
  };

  /** This function reads the grant of the host. A read with no newer grant keeps the grant that the dispatcher has. */
  const slotsOf = async (signal: Signal, machines: readonly ProviderMachine[] | null): Promise<{ readonly read: SlotRead; readonly error: string | null } | null> => {
    if (options.slots === undefined) return null;
    try {
      const answer = await options.slots(signal, heldSlots(machines));
      const parsed = parseSlotGrant({ format: SLOT_GRANT_FORMAT, epoch: answer.epoch, seq: answer.seq, slots: answer.slots });
      if (!parsed.ok) throw new TypeError(parsed.problems.join(" "));
      const next = parsed.grant;
      const read = compareGrant(held, next);
      if (read === "new") held = next;
      const error = `The grant ${String(next.epoch)}.${String(next.seq)} of ${String(next.slots)} slots is not newer than the grant that the dispatcher has.`;
      return { read, error: read === "old" ? error : null };
    } catch (error) {
      return { read: "silent", error: reasonOf(error) };
    }
  };

  /** This function gives the count of the spares of each size that fit in the free slots. The first sizes of the settings come first. */
  const sparesFor = (stopped: boolean): Record<string, number> => {
    const counts: Record<string, number> = {};
    if (stopped) return counts;
    let free = Math.min(settings.capacity, options.slots === undefined ? settings.capacity : (held?.slots ?? 0)) - state.lives.length;
    for (const size of settings.sizes) {
      const count = Math.min(settings.spares?.[size] ?? 0, Math.max(0, free));
      if (count > 0) counts[size] = count;
      free -= count;
    }
    return counts;
  };

  const once = async (signal: Signal): Promise<PassReport> => {
    const at = options.now();
    const wall = options.wall?.();
    const failures: PassFailure[] = [];
    const fail = (request: PassRequest, target: string, error: unknown, secret?: string): void => {
      failures.push({ request, target, text: reasonOf(error, secret) });
    };

    let stopped: boolean | null = null;
    try {
      const value: unknown = await options.stopped(signal);
      if (typeof value !== "boolean") throw new TypeError("The stop switch gave a value that is not true or false.");
      stopped = value;
    } catch (error) {
      fail("stop-switch", "", error);
    }

    let machines: readonly ProviderMachine[] | null = null;
    try {
      machines = await sendInSpan("machines", {}, async () => {
        const list = await provider.machines(signal);
        noteAnswer({ [REQUEST_ATTRIBUTES.count]: list.length });
        return list;
      });
      counted = true;
    } catch (error) {
      fail("machines", "", error);
    }

    // The source gets the run of each machine, also of a machine that the memory does not have. A machine of a peer is not a machine of this dispatcher.
    // It also gets the run of each queued job of the memory. Thus a partial list of runs does not start the time after of a job again.
    const known: readonly RunKey[] = [
      ...state.lives.map((each) => runOf(each.machine)),
      ...(machines ?? []).filter((each) => parsePeerName(settings, each.machine.name) === null).map((each) => runOf(each.machine)),
      ...(state.queued ?? []).map((each) => each.run),
    ];
    const requests: ViewRequest[] = rules.repositories.map((repository) => {
      const runs: RunKey[] = [];
      for (const each of known) {
        if (sameName(each.repository, repository) && !runs.some((run) => sameRun(each, run))) runs.push(each);
      }
      return { repository, runs };
    });
    const answers = await sendInSpan("views", { [REQUEST_ATTRIBUTES.views]: requests.length }, async () => {
      const list = await viewsOf(source, requests, signal);
      const failed = list.filter((each) => !each.ok).length;
      noteAnswer({ [REQUEST_ATTRIBUTES.failed]: failed }, failed);
      return list;
    });
    const views = requests.map(({ repository }, index): RepositoryObservation => {
      const answer = answers[index] as ViewAnswer;
      if (answer.ok) return { repository, view: answer.view };
      fail("view", repository, answer.error);
      return { repository, view: null };
    });

    const first = await firstOf(signal);
    // The grant is the last read before the plan. Thus the time from the read to the use of a slot is short.
    const granted = await slotsOf(signal, machines);

    const read = options.now();
    const seen: RunRecord[] = views.flatMap((each) => (each.view?.runs ?? []).map(({ run }) => run));
    const memory: MemoryRead[] = (machines ?? []).flatMap((each) =>
      each.memory === undefined ? [] : [{ machine: each.machine.name, guestMb: each.memory.guestMb }],
    );
    const hostMemory = (machines ?? []).flatMap(({ machine, hostMb }): HostMemoryRead[] => (hostMb === undefined ? [] : [{ machine: machine.name, hostMb }]));
    const viewed = views.flatMap((each) => (each.view === null ? [] : [each.repository]));
    const jobs: JobSight[] = views.flatMap((each) =>
      (each.view?.runs ?? []).flatMap((run) =>
        run.jobs.map(({ repository, runId, runAttempt, jobId, status, runner, name }) => ({
          repository,
          runId,
          runAttempt,
          jobId,
          status,
          runner,
          ...(typeof name === "string" ? { name } : {}),
        })),
      ),
    );
    const partial = views.flatMap((each) =>
      (each.view?.runs ?? []).flatMap(({ run, partial: part }): RunKey[] =>
        part === true ? [{ repository: run.repository, runId: run.runId, runAttempt: run.runAttempt }] : [],
      ),
    );

    const addresses = (machines ?? []).flatMap(({ machine, address }): MachineAddress[] =>
      address === undefined ? [] : [{ machine: machine.name, seconds: address }],
    );

    const traffic = (machines ?? []).flatMap(({ machine, traffic: counts }): MachineTraffic[] =>
      counts === undefined ? [] : [{ machine: machine.name, received: counts.received, sent: counts.sent }],
    );

    for (const [jobId, until] of others) if (until <= at) others.delete(jobId);
    const planned = plan(
      state,
      {
        now: at,
        stopped,
        views,
        machines,
        first: first.entries,
        ...(granted === null ? {} : { slots: held?.slots ?? 0 }),
        ...(others.size === 0 ? {} : { claimed: [...others.keys()] }),
      },
      { rules, times, settings },
    );
    state = planned.state;
    const steps: LifeStep[] = [...planned.steps];
    const destroys: string[] = [];
    const removals: PlannedRemoval[] = [];
    const made: MachineRecord[] = [];
    const asked: MachineAsk[] = [];
    let cut = false;
    const open = (): boolean => {
      if (signal.aborted) cut = true;
      return !signal.aborted;
    };

    const destroy = async (name: string): Promise<void> => {
      if (!open()) return;
      destroys.push(name);
      try {
        await sendInSpan("destroy", { [REQUEST_ATTRIBUTES.machine]: name }, () => provider.destroy(name, signal));
      } catch (error) {
        fail("destroy", name, error);
      }
    };
    const remove = async (removal: PlannedRemoval): Promise<void> => {
      if (!open()) return;
      removals.push(removal);
      try {
        const attributes = { [REQUEST_ATTRIBUTES.machine]: removal.name, [REQUEST_ATTRIBUTES.runner]: removal.runnerId, ...repositoryAttributes(removal.repository) };
        await sendInSpan("remove", attributes, () => source.remove(removal.repository, removal.runnerId, signal));
      } catch (error) {
        fail("remove", removal.name, error);
      }
    };
    const claims: ClaimAsk[] = [];
    const unclaimed: PlannedWait[] = [];
    /** This function gives `true` when the dispatcher has the claim of the job of a request, or when the options have no arbiter. */
    const claimOf = async ({ run, jobId }: PlannedMake): Promise<boolean> => {
      if (options.claim === undefined) return true;
      const from = options.now();
      const note = (outcome: "refused" | "silent", holder: string | null): false => {
        const reason = outcome === "refused" ? "claim" : "arbiter";
        if (jobId !== undefined) claims.push({ jobId, outcome, holder, ms: options.now() - from });
        unclaimed.push({ run, jobs: 1, reason, text: WAIT_TEXT[reason] });
        return false;
      };
      try {
        if (jobId === undefined) throw new RangeError("The plan gave no job id for the machine.");
        const request: ClaimRequest = { repository: run.repository, jobId, holder: settings.prefix, seconds: claimSeconds(times) };
        const send = options.claim.bind(options);
        const answer = await sendInSpan("claim", { ...runAttributes(run), [REQUEST_ATTRIBUTES.job]: String(jobId) }, async () => {
          const read = readClaimAnswer(await send(request, signal), request);
          noteAnswer({ [REQUEST_ATTRIBUTES.granted]: read.granted });
          return read;
        });
        if (!answer.granted) {
          others.set(jobId, options.now() + answer.seconds * 1000);
          return note("refused", answer.holder);
        }
        claims.push({ jobId, outcome: "granted", holder: answer.holder, ms: options.now() - from });
        return true;
      } catch (error) {
        fail("claim", jobId === undefined ? runLabel(run) : String(jobId), error);
        return note("silent", null);
      }
    };
    const taken = new Set(state.lives.map((each) => each.machine.name));
    const make = async (request: PlannedMake): Promise<void> => {
      if (!open() || !(await claimOf(request)) || !open()) return;
      const { run, size } = request;
      const label = runLabel(run);
      let name: string;
      try {
        name = machineName(settings.prefix, run, options.suffix());
        if (taken.has(name)) throw new RangeError("The suffix function gave the name of a machine that is there.");
      } catch (error) {
        fail("register", label, error);
        return;
      }
      taken.add(name);
      const attributes = { [REQUEST_ATTRIBUTES.machine]: name, [REQUEST_ATTRIBUTES.size]: size, ...runAttributes(run) };
      // The machine gets only the rules of the event of its run. The plan makes a machine only for a run that the pass saw.
      // A run with no record gets rules that permit no run.
      const event = seen.find((each) => sameRun(each, run))?.event ?? "";
      let configuration: string;
      try {
        ({ configuration } = await sendInSpan("register", attributes, () =>
          source.register({ repository: run.repository, name, labels: runnerLabels(label, size) }, signal),
        ));
      } catch (error) {
        fail("register", name, error);
        return;
      }
      // A registration with no machine stays when the signal stops the pass here. The next pass removes it.
      if (!open()) return;
      const machine: MachineRecord = { name, size, repository: run.repository, runId: run.runId, runAttempt: run.runAttempt };
      const life = startLife(options.now());
      state = { ...state, lives: [...state.lives, { machine, life }] };
      made.push(machine);
      asked.push({ machine: name, at: life.at, ...(request.jobId === undefined ? {} : { jobId: request.jobId }) });
      try {
        await sendInSpan("make", attributes, async () => {
          try {
            await provider.make({ machine, configuration, check: { rules: rulesOfEvent(rules, event), run } }, signal);
          } catch (error) {
            throw withoutSecret(error, configuration);
          }
        });
      } catch (error) {
        fail("make", name, error, configuration);
        const now = options.now();
        const step = advance(life, "provider.failed", now);
        if (step === null) return;
        const record: LifeStep = { machine: name, run, from: life.state, on: "provider.failed", to: step.life.state, transition: step.transition, at: now };
        steps.push(record);
        state = {
          ...state,
          lives: state.lives.map((each) => (each.machine.name === name ? { machine, life: step.life } : each)),
          failures: noteStep(state.failures, record),
        };
        // The provider can have a part of the machine. Thus the dispatcher asks it to destroy the machine.
        if (step.actions.includes("provider.destroy")) await destroy(name);
      }
    };

    // The removals and the destroys start together. Thus a source that does not answer cannot hold a destroy.
    // A removal starts first: a runner with no registration takes no job while the provider destroys its machine.
    await Promise.all([...planned.removals.map(remove), ...planned.destroys.map(destroy)]);
    await Promise.all(planned.makes.map(make));

    // The machines of the jobs come first: they take the spares, and the spares get only the slots that are still free.
    // Without the list or the stop switch, the dispatcher does not know the free slots. The spares then stay as they are.
    let wanted = 0;
    if (provider.spares !== undefined && machines !== null && stopped !== null && !signal.aborted) {
      const counts = sparesFor(stopped);
      wanted = Object.values(counts).reduce((sum, count) => sum + count, 0);
      try {
        const send = provider.spares.bind(provider);
        spare = await sendInSpan("spares", {}, async () => {
          const { ready, total } = await send(counts, signal);
          noteAnswer({ [REQUEST_ATTRIBUTES.ready]: ready, [REQUEST_ATTRIBUTES.spares]: total });
          return { ready, total };
        });
        sparesKnown = true;
      } catch (error) {
        fail("spares", "", error);
      }
    }
    const warm = (machines ?? []).filter((each) => each.spare === true).map((each) => each.machine.name);

    const firstRuns = planned.wanted.filter((each) => each.line !== null);
    const firstMade = made.filter((machine) => firstRuns.some((each) => sameRun(each.run, machine))).length;
    firstTotal += firstMade;

    let early = 0;
    const waits = [...planned.waits, ...unclaimed];
    for (const wait of waits) if (wait.reason === "after") early += wait.jobs;
    const alone = settings.peers === undefined && settings.after === undefined;

    const report: PassReport = {
      at,
      read,
      ...(wall === undefined ? {} : { epoch: Math.round(wall - at) }),
      listed: machines !== null,
      viewed,
      jobs,
      ...(partial.length === 0 ? {} : { partial }),
      ...(memory.length > 0 ? { memory } : {}),
      ...(hostMemory.length > 0 ? { hostMemory } : {}),
      asked,
      ...(addresses.length === 0 ? {} : { addresses }),
      ...(traffic.length === 0 ? {} : { traffic }),
      stopped,
      steps,
      adopted: planned.adopted,
      destroys,
      removals,
      made,
      waits,
      wanted: planned.wanted,
      ...(firstFile === undefined ? {} : { first: { runs: firstRuns.length, made: firstMade, total: firstTotal, bad: first.bad, error: first.error } }),
      ...(alone ? {} : { peers: { covered: planned.covered ?? 0, after: early } }),
      ...(granted === null ? {} : { slots: { grant: held, ...granted, used: usedSlots() } }),
      ...(options.claim === undefined ? {} : { claims }),
      ...(settings.spares === undefined && spare.total === 0 && warm.length === 0 ? {} : { spares: { wanted, ...spare, machines: warm } }),
      failures,
      lives: state.lives,
      cut,
    };
    last = { at, stopped, jobs, waits, runs: seen, ...(granted === null ? {} : { grant: held }) };
    return report;
  };

  return {
    async pass(signal: Signal): Promise<PassReport> {
      if (running) throw new Error("The pass before this pass did not end.");
      running = true;
      try {
        return await once(signal);
      } finally {
        running = false;
      }
    },
    state: (): DispatchState => state,
    status: (): DispatchStatus => {
      const status: DispatchStatus = { ...statusOf({ rules, state, last }), capacity: settings.capacity };
      // The grant is that of the last pass that ended. Thus no request of an older grant is in work when a host reads its number here.
      return options.slots === undefined ? status : { ...status, slots: { grant: last?.grant ?? null, used: usedSlots() } };
    },
  };
}
