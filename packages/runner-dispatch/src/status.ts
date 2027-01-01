import type { MachineState } from "./lifecycle.ts";
import type { DispatchState, PlannedWait, WaitReason } from "./plan.ts";
import { actorName, decide, type Refusal, type TrustRules } from "./policy.ts";
import type { JobStatus, SourceJob } from "./ports.ts";
import { sameName, sameRun, type RunKey, type RunRecord } from "./records.ts";
import type { SlotGrant, SlotStatus } from "./slots.ts";

/** This constant is the format id of a status record of a dispatcher. */
export const DISPATCH_STATUS_FORMAT = "dispatch-status/1";

/**
 * This list has the reasons that hold a job. A held job gets no machine until a person changes a rule, a label or the stop switch.
 * A job with another reason waits: a later pass can give it a machine with no change.
 */
export const HELD_REASONS: readonly WaitReason[] = Object.freeze(["trust", "label", "stop"]);

/**
 * This record tells why the policy trusts a run. Each field is the entry of the trust rules that admits the run, as the rules write it.
 * The head repository of a trusted run is always its repository.
 */
export interface Admitted {
  /** This field is `true`. */
  readonly trusted: true;
  /** This field is the entry of the served repositories that admits the repository of the run. */
  readonly repository: string;
  /** This field is the entry of the events that admits the event of the run. */
  readonly event: string;
  /** This field is the entry of the trusted accounts that admits the actor of the run. */
  readonly actor: string;
  /** This field is the entry of the trusted accounts that admits the actor of this try of the run. */
  readonly triggeringActor: string;
}

/** This record tells why the policy does not trust a run. */
export interface NotAdmitted {
  /** This field is `false`. */
  readonly trusted: false;
  /** This list has each rule that refused the run. */
  readonly refusals: readonly Refusal[];
}

/** This type is the answer of the trust rules for one run, with the entries that admit it or the rules that refuse it. */
export type Admission = Admitted | NotAdmitted;

/** This record is the job of a runner machine. */
export interface RunnerJob {
  /** This field is the id of the job. */
  readonly jobId: number;
  /** This field is the status of the job, as the source showed it. */
  readonly status: JobStatus;
}

/** This record is one runner machine of the dispatcher. */
export interface RunnerStatus {
  /** This field is the name of the machine and of its runner. */
  readonly machine: string;
  /** This field is the size class of the machine. */
  readonly size: string;
  /** This field is the state of the life of the machine. */
  readonly state: MachineState;
  /** This field is the time of the last transition of the machine, in milliseconds. */
  readonly since: number;
  /** This field is the run of the machine. */
  readonly run: RunKey;
  /** This field is the job that the runner of the machine has. It is `null` when the last pass saw no such job. */
  readonly job: RunnerJob | null;
  /** This field is the answer of the trust rules for the run. It is `null` when the last pass did not see the record of the run. */
  readonly trust: Admission | null;
}

/** This record is the queued jobs of one run that got no machine in the last pass. */
export interface QueueStatus {
  /** This field is the run of the jobs. */
  readonly run: RunKey;
  /** This field is the count of the jobs. */
  readonly jobs: number;
  /**
   * This list has the id of each queued job of the run with no runner, as the last pass saw it.
   * A machine of the run can take each of these jobs. Thus the list can have more jobs than `jobs`.
   */
  readonly queued: readonly number[];
  /** This field names the reason. */
  readonly reason: WaitReason;
  /** This field is `true` when the reason is in `HELD_REASONS`. */
  readonly held: boolean;
  /** This field tells the reason in sentences. */
  readonly text: string;
  /** This field is the answer of the trust rules for the run. It is `null` when the last pass did not see the record of the run. */
  readonly trust: Admission | null;
}

/** This record is the last live count of the double starts of a dispatcher and its peers. */
export interface DoubleStartsStatus {
  /** This field is the count of the jobs that had machines of two dispatchers at one time. The value 0 is the correct value. */
  readonly count: number;
  /** This list has the prefix of each dispatcher with a start in the count. A list with one name or none is a count with no data. */
  readonly dispatchers: readonly string[];
}

/** This record is the status of a dispatcher: each runner machine, its job and its trust, and the jobs that wait or are held. */
export interface DispatchStatus {
  /** This field is the format id `dispatch-status/1`. */
  readonly format: typeof DISPATCH_STATUS_FORMAT;
  /** This field is the time of the last pass, in milliseconds. It is `null` before the first pass. */
  readonly at: number | null;
  /** This field is `true` when the stop switch was on in the last pass. It is `null` when the pass could not read it, or before the first pass. */
  readonly stopped: boolean | null;
  /** This list has each machine of the memory of the dispatcher, in the order of the memory. */
  readonly runners: readonly RunnerStatus[];
  /** This list has the queued jobs that got no machine in the last pass, by run. */
  readonly queue: readonly QueueStatus[];
  /**
   * This optional field is the live setting `capacity`: the largest count of machines of the dispatcher.
   * A host compares it with the count in its own records. A dispatcher of an older version does not give it.
   */
  readonly capacity?: number;
  /** This optional field is the live count of the double starts. A host with peers adds it. It is `null` before the first count. */
  readonly doubleStarts?: DoubleStartsStatus | null;
  /** This optional field is the answer of the dispatcher to the grant of its host. It is there only for a dispatcher that follows a grant. */
  readonly slots?: SlotStatus;
}

/** This record has the facts of the last pass of a dispatcher that the status reads. A report of a pass has the first four fields. */
export interface LastPass {
  /** This field is the time of the pass, in milliseconds. */
  readonly at: number;
  /** This field is `true` when the stop switch was on. It is `null` when the pass could not read the switch. */
  readonly stopped: boolean | null;
  /** This list has each job of the views of the pass, with its status and its runner. */
  readonly jobs: readonly Pick<SourceJob, "repository" | "runId" | "runAttempt" | "jobId" | "status" | "runner">[];
  /** This list has the queued jobs that got no machine in the pass, with the reason. */
  readonly waits: readonly PlannedWait[];
  /** This list has the record of each run that the views of the pass showed. */
  readonly runs: readonly RunRecord[];
  /** This optional field is the grant that the pass followed, or `null` for no grant. */
  readonly grant?: SlotGrant | null;
}

/** This record has the facts that `statusOf` reads. */
export interface StatusInput {
  /** This field has the trust rules of the dispatcher. */
  readonly rules: TrustRules;
  /** This field is the memory of the dispatcher. */
  readonly state: DispatchState;
  /** This field is the last pass. It is `null` before the first pass. */
  readonly last: LastPass | null;
}

/** This function gives the first entry of a list that has the same name as the value, as GitHub compares names. */
const entryOf = (list: readonly string[], value: string): string => list.find((entry) => sameName(entry, value)) ?? value;

/**
 * This function gives the answer of the trust rules for a run, with the entries that admit it.
 * It uses `decide`. Thus a run is admitted exactly when the policy trusts it.
 *
 * @param rules - The trust rules
 * @param run - The record of the run
 * @returns The entries that admit the run, or the rules that refuse it
 */
export function admissionOf(rules: TrustRules, run: RunRecord): Admission {
  const decision = decide(rules, run);
  if (!decision.trusted) return { trusted: false, refusals: decision.refusals };
  return {
    trusted: true,
    repository: entryOf(rules.repositories, run.repository),
    event: run.event,
    actor: entryOf(rules.actors.map(actorName), run.actor),
    triggeringActor: entryOf(rules.actors.map(actorName), run.triggeringActor),
  };
}

/**
 * This function gives the status of a dispatcher from its memory and its last pass. It reads its input, and it changes nothing.
 *
 * - Each machine of the memory is a runner, with the job that its runner had in the last pass.
 * - Each wait of the last pass is an entry of the queue, with its reason. A held entry needs a change by a person.
 * - Each runner and each entry has the answer of the trust rules for its run, when the last pass saw the record of the run.
 *
 * @param input - The trust rules, the memory and the last pass
 * @returns The status record `dispatch-status/1`
 */
export function statusOf(input: StatusInput): DispatchStatus {
  const { rules, state, last } = input;
  const jobs = last?.jobs ?? [];
  const runs = last?.runs ?? [];
  const trustOf = (run: RunKey): Admission | null => {
    const record = runs.find((each) => sameRun(each, run));
    return record === undefined ? null : admissionOf(rules, record);
  };
  const runners = state.lives.map(({ machine, life }): RunnerStatus => {
    const run: RunKey = { repository: machine.repository, runId: machine.runId, runAttempt: machine.runAttempt };
    const sight = jobs.find((each) => each.runner === machine.name);
    return {
      machine: machine.name,
      size: machine.size,
      state: life.state,
      since: life.at,
      run,
      job: sight === undefined ? null : { jobId: sight.jobId, status: sight.status },
      trust: trustOf(run),
    };
  });
  const queue = (last?.waits ?? []).map(
    (wait): QueueStatus => ({
      run: wait.run,
      jobs: wait.jobs,
      queued: jobs.filter((each) => each.status === "queued" && each.runner === null && sameRun(each, wait.run)).map((each) => each.jobId),
      reason: wait.reason,
      held: HELD_REASONS.includes(wait.reason),
      text: wait.text,
      trust: trustOf(wait.run),
    }),
  );
  return {
    format: DISPATCH_STATUS_FORMAT,
    at: last?.at ?? null,
    stopped: last?.stopped ?? null,
    runners,
    queue,
  };
}
