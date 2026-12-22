import { randomBytes } from "node:crypto";
import { delay, platformClock } from "@mark1russell7/algebra/clock";
import {
  createDispatcher,
  type ClaimAnswer,
  type ClaimRequest,
  type Dispatcher,
  type DispatchSettings,
  type JobSource,
  type MachineProvider,
  type MachineTimes,
  type PassFailure,
  type PassReport,
  type SlotGrant,
  type TrustRules,
} from "@mark1russell7/runner-dispatch";
import { daemon, localDev, realClock, service, workerLoop } from "@mark1russell7/service";
import type { CheckFn, Clock, Profile, ServiceBuilder } from "@mark1russell7/service";
import { context, ROOT_CONTEXT, type Context } from "@opentelemetry/api";
import { tracedPass } from "./telemetry.ts";

const s = (value: number) => ({ value, unit: "s" });

/** This name is the name of the worker of the service: the loop of the passes. */
export const LOOP_NAME = "passes";

/** This name is the name of the check that fails when the loop makes no pass. */
export const PROGRESS_NAME = "passes-progress";

/**
 * These are the profiles of the shutdown, by name. `local` is for the computer of a developer.
 * `daemon` is for a host under a supervisor: a second signal has no effect, thus a pass ends.
 */
export const PROFILES: { readonly local: Profile; readonly daemon: Profile } = { local: localDev, daemon };

/** This name is the name of the phase of the shutdown that waits for the pass in work. */
export const DRAIN_PHASE = "drain";

/**
 * This function gives a copy of a profile with a new cap of its drain phase.
 * The other phases and the effect of a second signal do not change.
 * A longer drain lets a longer pass end at a shutdown: the bound of a pass is less than the drain.
 *
 * @param profile - The profile of the shutdown
 * @param drain - The new cap of the drain phase, in seconds
 * @returns The new profile
 */
export const withDrain = (profile: Profile, drain: number): Profile => {
  const phases = profile.phases ?? [];
  if (!phases.some((each) => each.name === DRAIN_PHASE)) throw new RangeError(`The profile has no phase "${DRAIN_PHASE}".`);
  return { ...profile, phases: phases.map((each) => (each.name === DRAIN_PHASE ? { ...each, cap: s(drain) } : each)) };
};

/** This record has the times of the loop of the dispatcher, each in seconds. */
export interface LoopTimes {
  /** This field is the time from the end of a pass to the start of the next pass. */
  readonly sleep: number;
  /** This field is the most time of one pass. At it, the loop stops the pass, and the pass is a failure. */
  readonly bound: number;
  /** This field is the wait after the first pass that failed. Each failure after it makes the wait two times longer. */
  readonly retry: number;
  /** This field is the longest wait after a pass that failed, before its jitter. The jitter adds the time `retry` at most. */
  readonly retryMax: number;
  /** This field is the most time of the close of the loop, at the shutdown of the service. */
  readonly close: number;
}

const LOOP_KEYS: readonly (keyof LoopTimes)[] = ["sleep", "bound", "retry", "retryMax", "close"];

const told = (value: unknown): string => (typeof value === "number" ? String(value) : `a value of the type ${typeof value}`);

/**
 * This function gives the longest time between the starts of two passes, in seconds.
 * It is the time `bound` plus the longer of two waits: the sleep, and the longest wait after a failure.
 *
 * @param loop - The times of the loop
 * @returns The longest time between two passes, in seconds
 */
export const longestGap = (loop: LoopTimes): number => loop.bound + Math.max(loop.sleep, loop.retryMax + loop.retry);

/**
 * This function gives the problems of the times of a loop. An empty list tells that the times are valid.
 * The times are valid when the loop keeps the time `pass` of the machines: the timers of a machine use that time.
 *
 * @param loop - The times of the loop, in seconds
 * @param pass - The time `pass` of the times of a machine, in seconds
 * @returns The problems, one sentence for each
 */
export const loopProblems = (loop: LoopTimes, pass: number): string[] => {
  const problems: string[] = [];
  for (const key of LOOP_KEYS) {
    const value: unknown = loop[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) problems.push(`The field ${key} is not a number above 0: ${told(value)}.`);
  }
  if (problems.length > 0) return problems;
  if (loop.retryMax < loop.retry) problems.push(`The field retryMax (${loop.retryMax} s) is less than the field retry (${loop.retry} s).`);
  const gap = longestGap(loop);
  if (!(gap <= pass)) problems.push(`The longest time between two passes is ${gap} s. It is more than the time pass of the machines: ${told(pass)} s.`);
  return problems;
};

/** These are the options of the service: the parts of a dispatcher, the times of its loop and the profile of its shutdown. */
export interface Options {
  /** This field has the trust rules. */
  readonly rules: TrustRules;
  /** This field has the times of a machine. Its time `pass` is also the stall time of the loop. */
  readonly times: MachineTimes;
  /** This field has the settings of the dispatcher. */
  readonly settings: DispatchSettings;
  /** This field is the source of the jobs. Each request gets the signal of its pass. */
  readonly source: JobSource<AbortSignal>;
  /** This field is the provider of the machines. Each request gets the signal of its pass. */
  readonly provider: MachineProvider<AbortSignal>;
  /** This function reads the stop switch. It gives `true` when the switch is on. */
  readonly stopped: (signal: AbortSignal) => boolean | Promise<boolean>;
  /** This function reads the text of the first list at a path, or it gives `null` when the file is not there. Settings with the field `firstFile` need it. */
  readonly firstList?: ((path: string, signal: AbortSignal) => Promise<string | null>) | undefined;
  /** This function reads the grant of slots of the host. It gets the count of the machines, and it throws when there is no grant. Without it, only the capacity of the settings is the limit. */
  readonly slots?: ((signal: AbortSignal, used: number | null) => Promise<SlotGrant>) | undefined;
  /** This function asks the arbiter for the claim of one job. Without it, the dispatcher makes a machine with no claim. */
  readonly claim?: ((request: ClaimRequest, signal: AbortSignal) => Promise<ClaimAnswer>) | undefined;
  /** This field has the times of the loop. */
  readonly loop: LoopTimes;
  /** This profile gives the phases of the shutdown and the effect of a second signal. */
  readonly profile: Profile;
  /** This function gets the report of each pass. A report has no one-job configuration, thus a log can keep it. */
  readonly onReport: (report: PassReport) => void;
  /** This function gets each pass that failed, with the count of failures in sequence. */
  readonly onError?: ((error: unknown, failures: number) => void) | undefined;
  /** This clock is the clock of the loop and of the dispatcher. Give the same clock to `run()`. The default is `realClock`. */
  readonly clock?: Clock | undefined;
  /** This function gives the wall time in milliseconds of the Unix epoch. The records of two dispatchers then have one clock. The default is `Date.now`. */
  readonly wall?: (() => number) | undefined;
  /** This function gives the random numbers of the jitter, from 0 up to 1. The default is `Math.random`. */
  readonly random?: (() => number) | undefined;
  /** This function gives the last part of the name of a new machine. The default is `randomSuffix`. */
  readonly suffix?: (() => string) | undefined;
  /**
   * This optional field is the dispatcher of the loop, from `dispatcherFor` with the same options.
   * A host gives it when it also serves the procedures of the dispatcher. The default is a new dispatcher.
   */
  readonly dispatcher?: Dispatcher<AbortSignal> | undefined;
}

/**
 * This function gives the last part of the name of a new machine: 8 digits of base 16.
 * The digits come from the random source of the system.
 *
 * @returns The 8 digits
 */
export const randomSuffix = (): string => randomBytes(4).toString("hex");

const SHOWN_FAILURES = 5;

/** This function tells the failed requests of a pass in one text, with 5 requests at most. */
const failureText = (failures: readonly PassFailure[]): string => {
  const shown = failures.slice(0, SHOWN_FAILURES).map((each) => `${each.target === "" ? each.request : `${each.request} ${each.target}`}: ${each.text}`);
  const more = failures.length - shown.length;
  return `Failed requests of the pass: ${failures.length}. ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
};

/**
 * This function makes the dispatcher of the service from its options, on the clock of the options.
 * A host that serves the procedures of the dispatcher makes it first, and gives it to `declare` and to `dispatcherModule`.
 *
 * @param options - The parts of a dispatcher and its clock
 * @returns The dispatcher
 * @throws RangeError when the trust rules, the times of a machine or the settings are not valid
 */
export const dispatcherFor = (
  options: Pick<Options, "rules" | "times" | "settings" | "source" | "provider" | "stopped" | "firstList" | "slots" | "claim" | "clock" | "wall" | "suffix">,
): Dispatcher<AbortSignal> => {
  const clock = options.clock ?? realClock;
  return createDispatcher<AbortSignal>({
    rules: options.rules,
    times: options.times,
    settings: options.settings,
    source: options.source,
    provider: options.provider,
    now: () => clock.now(),
    wall: options.wall ?? Date.now,
    suffix: options.suffix ?? randomSuffix,
    stopped: options.stopped,
    firstList: options.firstList,
    slots: options.slots,
    claim: options.claim,
  });
};

/**
 * This function declares the dispatcher as one service. It starts nothing: `describe()` gives the declaration as data.
 * The loop of the passes is a worker of the service, with one lane.
 *
 * - A pass with a failed request is a failure of the loop. The loop then waits longer before the next pass.
 * - The check `passes-progress` fails when no pass ended in the time `pass`. It gates the liveness of the service.
 * - Each pass has a span `runner_dispatch.pass`. The functions `onReport` and `onError` operate in the context of the pass.
 * - A shutdown leaves each machine. The next start of the service finds each machine in the list of the provider.
 *
 * @param options - The parts of a dispatcher, the times of its loop and the profile of its shutdown
 * @returns The builder of the service
 * @throws RangeError when the trust rules, the times of a machine, the settings or the times of the loop are not valid
 */
export const declare = (options: Options): ServiceBuilder => {
  const clock = options.clock ?? realClock;
  const dispatcher = options.dispatcher ?? dispatcherFor(options);
  const problems = loopProblems(options.loop, options.times.pass);
  if (problems.length > 0) throw new RangeError(`The times of the loop are not valid. ${problems.join(" ")}`);

  // The mark is the time of the start of the first pass, then the time of the end of the last pass.
  let mark: number | null = null;
  const stall = options.times.pass * 1000;
  const progress: CheckFn = () => (mark === null || clock.now() - mark <= stall ? "ok" : "error");

  // The loop tells an error after the span of its pass ended. The context of the pass gives the error record the same trace.
  let passContext: Context = ROOT_CONTEXT;
  const { onError } = options;

  const loop = workerLoop(
    {
      worker_sleep: s(options.loop.sleep),
      unit_processing_time: s(options.loop.bound),
      retry_base: s(options.loop.retry),
      retry_cap: s(options.loop.retryMax),
      close_bound: s(options.loop.close),
      concurrency: { value: 1, unit: "count" },
    },
    {
      iteration: async ({ signal }): Promise<void> => {
        mark ??= clock.now();
        try {
          const report = await tracedPass(
            options.settings.prefix,
            () => {
              passContext = context.active();
              return dispatcher.pass(signal);
            },
            options.onReport,
          );
          if (report.cut) throw new Error("The signal stopped the pass before each request started.");
          if (report.failures.length > 0) throw new Error(failureText(report.failures));
        } finally {
          mark = clock.now();
        }
      },
      clock,
      random: options.random,
      onError: onError === undefined ? undefined : (error, failures) => context.with(passContext, () => onError(error, failures)),
    },
  );

  return (
    service("dispatcher")
      .worker(LOOP_NAME, loop.knobs, loop)
      .check(
        {
          name: PROGRESS_NAME,
          dependency: null,
          step: "progress",
          ownConnection: false,
          gates: "liveness",
          poll: { interval: s(5), jitter: 0.2, timeout: s(1) },
          marks: { loops: [LOOP_NAME], stall: s(options.times.pass) },
        },
        progress,
      )
      // The service has no listener, thus no check gates its readiness.
      .readiness({ type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 })
      .liveness({ type: "window", failAfter: s(45) })
      .startup(s(30))
      .profile(options.profile)
  );
};

export { ALARMS_PATH, alarmsProcedure, dispatcherModule, STATUS_PATH, statusProcedure, type AlarmSource, type AlarmStatus, type StatusSource } from "./procedures.ts";
export { askArbiter, CLAIMS_PATH, claimsModule, memoryArbiter, type ClaimArbiter, type ClaimCall } from "./claims.ts";
export { isLeaseUrl, LEASE_PATH, sendLeaseReport, slotLease, type LeaseAnswer, type LeaseCall, type LeasePorts, type LeaseSettings } from "./slot-lease.ts";
export { doubleStartWatch, startBook, STARTS_PATH, startsProcedure, type DoubleStartWatch, type StartBook, type StartSource } from "./starts.ts";
export { diagnosticLogger, STATUS_BASE_PATH, STATUS_CALL_LIMIT_MS, STATUS_DEFAULT_HOST, STATUS_HOST, statusHost, type StatusHostOptions } from "./status-host.ts";

/** This constant is the default count of passes of a round, at most. */
export const ROUND_PASSES = 30;

/** This type has the parts of a dispatcher for a round: the options of the service, with no loop and no profile. */
export type RoundParts = Pick<Options, "rules" | "times" | "settings" | "source" | "provider" | "stopped" | "firstList" | "slots" | "claim" | "onReport" | "clock" | "wall" | "suffix">;

/** These are the options of a round. */
export interface RoundOptions extends RoundParts {
  /** This field is the count of passes of the round, at most. */
  readonly passes: number;
  /** This field is the time from the end of a pass to the start of the next pass, in seconds. */
  readonly sleep: number;
  /**
   * This function waits for a time in milliseconds, for a test. The default is `delay` on the clock of the round.
   * The default clock is `platformClock()`, because its timers keep the process alive.
   */
  readonly wait?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
}

/**
 * This type tells why a round ended:
 *
 * - `settled`: a pass was settled.
 * - `bound`: the round did its count of passes, and no pass was settled.
 * - `signal`: the signal stopped the round.
 */
export type RoundEnd = "settled" | "bound" | "signal";

/** This record is the result of a round. */
export interface RoundResult {
  /** This field is the count of the passes of the round. */
  readonly passes: number;
  /** This field tells why the round ended. */
  readonly end: RoundEnd;
  /** This field is the count of the passes with a request that failed. */
  readonly failures: number;
}

/**
 * This function tells if a pass is settled: the next pass changes nothing until a different process acts.
 *
 * - The pass read the stop switch, and the signal did not stop it.
 * - The pass made no transition, adopted no machine and sent no request. No request failed.
 * - Each machine is in the state `asked`. It waits for the starter of its runner.
 * - No job waits for the time `after` of the settings. Such a job gets its machine from a later pass.
 *
 * @param report - The report of the pass
 * @returns `true` when the pass is settled
 */
export const settled = (report: PassReport): boolean =>
  report.stopped !== null &&
  !report.cut &&
  report.steps.length + report.adopted.length + report.destroys.length + report.removals.length + report.made.length + report.failures.length === 0 &&
  report.lives.every((each) => each.life.state === "asked") &&
  (report.peers?.after ?? 0) === 0;

/**
 * This function does one round: passes until a pass is settled, or until the count `passes`. Then it ends.
 * A round lets a different process start each runner between two rounds. Thus no runner operates in the process of the token.
 *
 * - A new round adopts each machine of the provider, because the memory of a round ends with its process.
 * - A pass that failed does not stop the round. The next pass tries again after the sleep.
 * - The signal stops the round after its pass, or during its sleep.
 *
 * @param options - The parts of a dispatcher, the count of passes and the sleep
 * @param signal - The signal that stops the round
 * @returns The result of the round
 * @throws RangeError when the parts, the count of passes or the sleep are not valid
 */
export const round = async (options: RoundOptions, signal: AbortSignal): Promise<RoundResult> => {
  if (!Number.isInteger(options.passes) || options.passes < 1) throw new RangeError("The count of passes of a round is not a whole number from 1.");
  if (typeof options.sleep !== "number" || !Number.isFinite(options.sleep) || options.sleep < 0) throw new RangeError("The sleep of a round is not a number from 0.");
  const clock = options.clock ?? platformClock();
  const wait = options.wait ?? ((ms: number, stop: AbortSignal) => delay(clock, ms, stop));
  const dispatcher = dispatcherFor({ ...options, clock });
  let failures = 0;
  for (let pass = 1; ; pass += 1) {
    if (signal.aborted) return { passes: pass - 1, end: "signal", failures };
    let report: PassReport;
    try {
      report = await tracedPass(options.settings.prefix, () => dispatcher.pass(signal), options.onReport);
    } catch (error) {
      if (signal.aborted) return { passes: pass, end: "signal", failures };
      throw error;
    }
    if (report.failures.length > 0) failures += 1;
    if (signal.aborted) return { passes: pass, end: "signal", failures };
    if (settled(report)) return { passes: pass, end: "settled", failures };
    if (pass >= options.passes) return { passes: pass, end: "bound", failures };
    try {
      await wait(options.sleep * 1000, signal);
    } catch (error) {
      if (signal.aborted) return { passes: pass, end: "signal", failures };
      throw error;
    }
  }
};
