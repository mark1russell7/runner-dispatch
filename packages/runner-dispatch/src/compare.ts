import { bootstrapClusters, median } from "@mark1russell7/rigor-statistics";
import type { MachineMeasure } from "./measures.ts";
import { isObject } from "./policy.ts";
import { foldName } from "./records.ts";
import type { Period } from "./summary.ts";

/** This constant is the format of a comparison of two kinds of runners. */
export const RUNNER_COMPARISON_FORMAT = "runner-comparison/1";

/** This record is one completed job of GitHub, for a comparison. Each time is in milliseconds. */
export interface ComparedJob {
  /** This field is the id of the job. */
  readonly id: number;
  /** This field is the repository of the job, as `owner/name`. */
  readonly repository: string;
  /** This field is the commit of the run. */
  readonly commit: string;
  /** This field is the name of the workflow. */
  readonly workflow: string;
  /** This field is the name of the job in its workflow. */
  readonly name: string;
  /** This field has the labels of the job. They tell the kind of its runner. */
  readonly labels: readonly string[];
  /** This field is the time when the job came into the queue. */
  readonly queued: number;
  /** This field is the start time of the job on its runner. */
  readonly started: number;
  /** This field is the end time of the job. */
  readonly completed: number;
  /** This field is the result of the job, for example `success`. */
  readonly conclusion: string;
  /** This optional field is the name of the runner of the job. A one-job machine gives its name to its runner. */
  readonly runner?: string;
}

/** This record has the jobs of the pages of GitHub, and the count of the entries that a comparison does not use. */
export interface JobsReading {
  readonly jobs: readonly ComparedJob[];
  /** This field is the count of the entries with a missing or wrong field, for example a job that is not completed. */
  readonly bad: number;
}

/** This record has a label for each of the two kinds of runners. */
export interface RunnerKinds {
  /** This field is a label that only the one-job machines have. */
  readonly oneJob: string;
  /** This field is a label that only the runners that stay have. */
  readonly stays: string;
}

/** This record is the difference of one time in the pairs. A value under 0 tells that the one-job machines are faster. */
export interface TimeComparison {
  /** This field is the median of the one-job machines, in milliseconds. */
  readonly oneJob: number;
  /** This field is the median of the runners that stay, in milliseconds. */
  readonly stays: number;
  /** This field is the median of the difference in each pair, in milliseconds. */
  readonly difference: number;
  /** This field is the low end of the 95% interval of the difference. The draws are whole commits, because the jobs of one commit are not independent. */
  readonly low: number;
  /** This field is the high end of the 95% interval of the difference. */
  readonly high: number;
}

/** This record is a pair with two different results. */
export interface DifferentResult {
  readonly repository: string;
  readonly commit: string;
  readonly workflow: string;
  readonly name: string;
  /** This field is the result on the one-job machine. */
  readonly oneJob: string;
  /** This field is the result on the runner that stays. */
  readonly stays: string;
}

/** This record compares the pairs whose one-job machines started in one way: from a spare, or as a new clone. */
export interface StartComparison {
  /** This field is the count of the pairs. */
  readonly pairs: number;
  /** This field is the count of the pairs with two different results. */
  readonly different: number;
  /** This field compares the time in the queue. It is `null` with no pair. */
  readonly wait: TimeComparison | null;
  /** This field compares the time on the runner. It is `null` with no pair of two jobs that passed. */
  readonly run: TimeComparison | null;
}

/** This record compares the two starts of a one-job machine with the runners that stay. */
export interface StartsComparison {
  /** This field has the pairs whose machine came from a spare. Their jobs waited for no clone and no boot. */
  readonly spare: StartComparison;
  /** This field has the pairs whose machine is a new clone: its dispatcher asked for it, and the record has no mark of a spare. */
  readonly fresh: StartComparison;
  /** This field is the count of the pairs whose machine has no record, or a record of an adopted machine with no mark. They are in neither of the two comparisons. */
  readonly unknown: number;
}

/** This record compares the one-job machines with the runners that stay, on the same jobs of the same commits. */
export interface RunnerComparison {
  /** This field is the format `runner-comparison/1`. */
  readonly format: typeof RUNNER_COMPARISON_FORMAT;
  /** This field is the count of the pairs: a job that each of the two kinds completed on one commit. */
  readonly pairs: number;
  /** This field is the count of the commits of the pairs. */
  readonly commits: number;
  /** This field is the period of the pairs: the first and the last time that a job of a pair came into the queue. It is `null` with no pair. */
  readonly period: Period | null;
  /** This field is the count of the jobs with no partner of the other kind. */
  readonly alone: { readonly oneJob: number; readonly stays: number };
  /** This field compares the time in the queue. It is `null` with no pair. */
  readonly wait: TimeComparison | null;
  /** This field compares the time on the runner. It is `null` with no pair of two jobs that passed. */
  readonly run: TimeComparison | null;
  /** This list has each pair with two different results. The good count is 0. */
  readonly different: readonly DifferentResult[];
  /** This optional field compares the spares and the new clones apart. It is there only when the comparison gets the records of the machines. */
  readonly starts?: StartsComparison;
}

/** This constant is the seed of the draws of the intervals. */
const SEED = 1;
const REPOSITORY = /\/repos\/([^/]+\/[^/]+)\/actions\/runs\//;

const jobOf = (value: unknown): ComparedJob | null => {
  if (!isObject(value)) return null;
  const text = (field: string): string => (typeof value[field] === "string" ? value[field] : "");
  const { id, labels } = value;
  const repository = REPOSITORY.exec(text("run_url"))?.[1];
  const [queued, started, completed] = [text("created_at"), text("started_at"), text("completed_at")].map((each) => Date.parse(each)) as [number, number, number];
  if (typeof id !== "number" || repository === undefined || !Array.isArray(labels) || !labels.every((label): label is string => typeof label === "string")) return null;
  if (text("status") !== "completed" || text("conclusion") === "" || text("head_sha") === "" || text("name") === "") return null;
  if (![queued, started, completed].every(Number.isFinite) || started < queued || completed < started) return null;
  const runner = text("runner_name");
  return {
    id, repository, commit: text("head_sha"), workflow: text("workflow_name"), name: text("name"), labels, queued, started, completed,
    conclusion: text("conclusion"),
    ...(runner === "" ? {} : { runner }),
  };
};

/**
 * This function takes the jobs from the pages of the API of GitHub (`GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs`).
 * It is a function with no effect. A job that is in two pages counts one time.
 *
 * @param pages - The pages, from JSON: each is an object with the list `jobs`
 * @returns The completed jobs, and the count of the other entries
 */
export function jobsOfPages(pages: readonly unknown[]): JobsReading {
  const jobs = new Map<number, ComparedJob>();
  let bad = 0;
  for (const page of pages) {
    const entries = isObject(page) && Array.isArray(page["jobs"]) ? (page["jobs"] as readonly unknown[]) : [null];
    for (const entry of entries) {
      const job = jobOf(entry);
      if (job === null) bad += 1;
      else jobs.set(job.id, job);
    }
  }
  return { jobs: [...jobs.values()], bad };
}

/** This constant has the results of a job that did its work. A job that somebody canceled tells nothing about its runner. */
const DONE: readonly string[] = ["success", "failure", "timed_out"];

interface Pair {
  readonly oneJob: ComparedJob;
  readonly stays: ComparedJob;
}

const compareTimes = (pairs: readonly Pair[], timeOf: (job: ComparedJob) => number): TimeComparison | null => {
  if (pairs.length === 0) return null;
  const difference = bootstrapClusters(
    pairs,
    (pair) => `${foldName(pair.stays.repository)}@${pair.stays.commit}`,
    (rows) => median(rows.map((pair) => timeOf(pair.oneJob) - timeOf(pair.stays))),
    { runs: 2000, seed: SEED },
  );
  return {
    oneJob: median(pairs.map((pair) => timeOf(pair.oneJob))),
    stays: median(pairs.map((pair) => timeOf(pair.stays))),
    difference: difference.estimate,
    low: difference.low,
    high: difference.high,
  };
};

const isDifferent = ({ oneJob, stays }: Pair): boolean => oneJob.conclusion !== stays.conclusion;

const compareWait = (pairs: readonly Pair[]): TimeComparison | null => compareTimes(pairs, (job) => job.started - job.queued);

const compareRun = (pairs: readonly Pair[]): TimeComparison | null =>
  compareTimes(pairs.filter((pair) => pair.oneJob.conclusion === "success" && pair.stays.conclusion === "success"), (job) => job.completed - job.started);

const compareStarts = (pairs: readonly Pair[], machines: readonly Pick<MachineMeasure, "machine" | "asked" | "spare">[]): StartsComparison => {
  // A process that starts again adopts its machines (`asked: null`), and it does not know which ones came from a spare.
  const spares = new Map(machines.map(({ machine, asked, spare }) => [machine, spare === true ? true : asked === null ? undefined : false]));
  const startOf = ({ oneJob }: Pair): boolean | undefined => (oneJob.runner === undefined ? undefined : spares.get(oneJob.runner));
  const compared = (spare: boolean): StartComparison => {
    const some = pairs.filter((pair) => startOf(pair) === spare);
    return { pairs: some.length, different: some.filter(isDifferent).length, wait: compareWait(some), run: compareRun(some) };
  };
  return { spare: compared(true), fresh: compared(false), unknown: pairs.filter((pair) => startOf(pair) === undefined).length };
};

const periodOf = (pairs: readonly Pair[]): Period | null => {
  const times = pairs.flatMap(({ oneJob, stays }) => [oneJob.queued, stays.queued]);
  return times.length === 0 ? null : { from: times.reduce((a, b) => Math.min(a, b)), to: times.reduce((a, b) => Math.max(a, b)) };
};

/**
 * This function compares the one-job machines with the runners that stay. It is a function with no effect.
 * A pair is the first job of each kind with the same repository, commit, workflow and name. Thus the two kinds do the same work.
 * The time on the runner comes only from the pairs with two jobs that passed, because a job that fails stops early.
 *
 * @param jobs - The completed jobs, for example from `jobsOfPages`
 * @param kinds - The label of each kind
 * @param machines - The records of the one-job machines. With them, the field `starts` compares the spares and the new clones apart
 * @returns The comparison
 * @throws RangeError when the two labels are the same
 */
export function compareRunners(jobs: readonly ComparedJob[], kinds: RunnerKinds, machines?: readonly Pick<MachineMeasure, "machine" | "asked" | "spare">[]): RunnerComparison {
  if (foldName(kinds.oneJob) === foldName(kinds.stays)) throw new RangeError("The two kinds of runners have the same label.");
  const firsts = (label: string): Map<string, ComparedJob> => {
    const found = new Map<string, ComparedJob>();
    for (const job of [...jobs].sort((a, b) => a.queued - b.queued || a.id - b.id)) {
      if (!DONE.includes(job.conclusion) || !job.labels.some((each) => foldName(each) === foldName(label))) continue;
      const key = JSON.stringify([foldName(job.repository), job.commit, job.workflow, job.name]);
      if (!found.has(key)) found.set(key, job);
    }
    return found;
  };
  const oneJob = firsts(kinds.oneJob);
  const stays = firsts(kinds.stays);
  const pairs = [...oneJob].flatMap(([key, job]): Pair[] => {
    const partner = stays.get(key);
    return partner === undefined ? [] : [{ oneJob: job, stays: partner }];
  });
  return {
    format: RUNNER_COMPARISON_FORMAT,
    pairs: pairs.length,
    commits: new Set(pairs.map((pair) => `${foldName(pair.stays.repository)}@${pair.stays.commit}`)).size,
    period: periodOf(pairs),
    alone: { oneJob: oneJob.size - pairs.length, stays: stays.size - pairs.length },
    wait: compareWait(pairs),
    run: compareRun(pairs),
    different: pairs
      .filter(isDifferent)
      .map((pair) => ({ repository: pair.stays.repository, commit: pair.stays.commit, workflow: pair.stays.workflow, name: pair.stays.name, oneJob: pair.oneJob.conclusion, stays: pair.stays.conclusion })),
    ...(machines === undefined ? {} : { starts: compareStarts(pairs, machines) }),
  };
}
