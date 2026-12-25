import { dispatcherOf } from "./double-starts.ts";
import { isObject } from "./policy.ts";

const MINUTE = 60_000;

/**
 * This constant is the time from the last sign of a machine to the end of its job at GitHub, in milliseconds.
 * The value is from one measured loss: GitHub ended the job approximately 9.5 minutes after the machine went away.
 */
export const LOST_WAIT_MS: number = 9.5 * MINUTE;

/**
 * This constant is the largest difference of the times of two machines that went away together, in milliseconds.
 * A job that starts this soon after a loss shows that its host is up.
 */
export const SAME_LOSS_MS: number = 3 * MINUTE;

/** This record is one completed job of a run with its runner. Each time is in milliseconds since 1970. */
export interface MachineJob {
  /** This field is the name of the job. */
  readonly name: string;
  /** This field is the name of the runner. A one-job machine has the name that `machineName` gives. */
  readonly runner: string;
  /** This field is the result of the job, for example `failure`. */
  readonly conclusion: string;
  /** This field is the start time of the job on its runner. */
  readonly started: number;
  /** This field is the end time of the job at GitHub. */
  readonly completed: number;
  /** This list has the result of each step. A step that did not end has the value `null`. */
  readonly steps: readonly (string | null)[];
}

/** This record has the jobs that ran on a runner, and the count of the entries that the function cannot use. */
export interface MachineJobsReading {
  readonly jobs: readonly MachineJob[];
  /** This field is the count of the entries that are not a job, or that have a wrong time. A page with no list counts one time. */
  readonly bad: number;
}

/** This record is the largest use of memory of a job in an earlier run, and the limit of the job. */
export interface JobMemory {
  /** This field is the largest use of memory, in MB. */
  readonly peakMb: number;
  /** This field is the limit of the memory, in MB. */
  readonly limitMb: number;
}

/** This type is the probable cause of a lost machine. */
export type LostCause = "memory" | "power" | "network" | "unknown";

/** This record is one machine that went away while it did a job. */
export interface LostMachine {
  /** This field is the name of the job. */
  readonly job: string;
  /** This field is the name of the runner of the machine. */
  readonly runner: string;
  /** This field is the approximate time of the loss, in milliseconds since 1970. */
  readonly at: number;
  /** This field is the most probable cause. It is not a proof: only the host has the log of its machine. */
  readonly cause: LostCause;
  /** This field has the facts behind the cause, as text. */
  readonly why: string;
}

/** This record has the facts that the jobs of a run do not have. */
export interface LostMachineFacts {
  /** This function gives the memory of a job from an earlier run. It gives `undefined` for a job with no reading. The default has no reading. */
  readonly memoryOf?: (job: MachineJob) => JobMemory | undefined;
  /** This function gives the host of a runner. The default is `dispatcherOf`: it is correct when each host has its own dispatcher. */
  readonly hostOf?: (runner: string) => string;
}

/** This function reads one entry. It gives `null` for a job with no runner or with no end, and `undefined` for a wrong entry. */
const jobOf = (value: unknown): MachineJob | null | undefined => {
  if (!isObject(value)) return undefined;
  const text = (field: string): string => (typeof value[field] === "string" ? value[field] : "");
  if (text("name") === "") return undefined;
  if (text("runner_name") === "" || text("conclusion") === "") return null;
  const started = Date.parse(text("started_at"));
  const completed = Date.parse(text("completed_at"));
  if (!Number.isFinite(started) || !Number.isFinite(completed)) return undefined;
  const steps = Array.isArray(value["steps"]) ? (value["steps"] as readonly unknown[]) : [];
  return {
    name: text("name"),
    runner: text("runner_name"),
    conclusion: text("conclusion"),
    started,
    completed,
    steps: steps.filter(isObject).map((step) => (typeof step["conclusion"] === "string" ? step["conclusion"] : null)),
  };
};

/**
 * This function takes the jobs that ran on a runner from the pages of the API of GitHub (`GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs`).
 * It is a function with no effect. A job that no runner took is not in the list, and it is not a wrong entry.
 * A job that did not end is also not in the list. GitHub shows the job of a lost machine as a job in progress for some minutes.
 * Thus such a job does not show that its host is up.
 *
 * @param pages - The pages of one run, from JSON: each is an object with the list `jobs`
 * @returns The jobs, and the count of the wrong entries
 */
export function machineJobsOfPages(pages: readonly unknown[]): MachineJobsReading {
  const jobs = new Map<string, MachineJob>();
  let bad = 0;
  for (const page of pages) {
    const entries = isObject(page) && Array.isArray(page["jobs"]) ? (page["jobs"] as readonly unknown[]) : [undefined];
    for (const entry of entries) {
      const job = jobOf(entry);
      if (job === undefined) bad += 1;
      // A job can be in two pages when the list changes between two reads.
      else if (job !== null) jobs.set(JSON.stringify([job.name, job.runner, job.started]), job);
    }
  }
  return { jobs: [...jobs.values()], bad };
}

/**
 * This function tells if the machine of a job went away. GitHub ends such a job with the result `failure` and with no failed step.
 * One step or more did not end.
 *
 * @param job - The job
 * @returns `true` for a job whose machine went away
 */
export function isLostJob(job: MachineJob): boolean {
  return job.conclusion === "failure" && !job.steps.includes("failure") && job.steps.includes(null);
}

/**
 * This function gives each machine that went away in a run, with its probable cause. It is a function with no effect.
 * It uses the first rule that is true:
 *
 * 1. Machines of two hosts or more went away together. The cause is the network, or the power of the place.
 * 2. Two machines or more of one host went away together, and no other job of the host went on. The cause is the power of the host.
 * 3. The job used more memory than its limit in an earlier run. The cause is the memory.
 * 4. The cause is not known.
 *
 * @param jobs - The jobs of one run, for example from `machineJobsOfPages`
 * @param facts - The memory of a job and the host of a runner
 * @returns The lost machines, in the order of the jobs
 */
export function lostMachines(jobs: readonly MachineJob[], facts: LostMachineFacts = {}): LostMachine[] {
  const { memoryOf = () => undefined, hostOf = dispatcherOf } = facts;
  const lost = jobs.filter(isLostJob).map((job) => ({ job, host: hostOf(job.runner), at: Math.max(job.started, job.completed - LOST_WAIT_MS) }));
  return lost.map(({ job, host, at }) => {
    const same = lost.filter((other) => Math.abs(other.at - at) <= SAME_LOSS_MS);
    const hosts = [...new Set(same.map((other) => other.host))].sort();
    const alive = jobs.find((other) => !isLostJob(other) && hostOf(other.runner) === host && other.started <= at + SAME_LOSS_MS && other.completed > at);
    const answer = (cause: LostCause, why: string): LostMachine => ({ job: job.name, runner: job.runner, at, cause, why });
    if (hosts.length > 1) return answer("network", `${same.length} machines of the hosts ${hosts.join(" and ")} went away at the same time, so the network or the power of the place had a cut`);
    if (same.length > 1 && alive === undefined) return answer("power", `${same.length} machines of the host ${host} went away at the same time, and no job of the host went on`);
    const up = alive === undefined ? `no other job shows if the host ${host} stayed up` : `the host ${host} stayed up, because it ran ${alive.name}`;
    const memory = memoryOf(job);
    if (memory === undefined) return answer("unknown", `${up}, and there is no reading of the memory of this job`);
    const use = `the job used up to ${memory.peakMb} MB of memory in the last run with a reading, and its limit is ${memory.limitMb} MB`;
    return answer(memory.peakMb > memory.limitMb ? "memory" : "unknown", `${up}, and ${use}`);
  });
}

/**
 * This function gives the text of a lost machine for a report. The text is one clause with no first capital letter and no full stop.
 *
 * @param machine - The lost machine
 * @returns The text
 */
export function lostMachineText({ job, runner, at, cause, why }: LostMachine): string {
  const time = `${new Date(at).toISOString().slice(11, 16)} UTC`;
  return `the runner machine ${runner} of ${job} went away at approximately ${time}, ${cause === "unknown" ? "and the cause is not known" : `and the probable cause is the ${cause}`}: ${why}`;
}
