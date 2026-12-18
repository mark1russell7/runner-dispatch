import type { MachineMeasure } from "./measures.ts";
import { foldName, type RunKey } from "./records.ts";

/** This constant is the format of the count of the double starts. */
export const DOUBLE_STARTS_FORMAT = "double-starts/1";

/** This record is one machine that a dispatcher asked for a job. */
export interface JobStart {
  /** This field is the prefix of the dispatcher: the first part of the name of the machine. */
  readonly dispatcher: string;
  /** This field is the name of the machine. */
  readonly machine: string;
}

/** This record is one job that got a machine from two dispatchers or more. */
export interface DoubleStart {
  /** This field is the run of the job. */
  readonly run: RunKey;
  /** This field is the id of the job. */
  readonly jobId: number;
  /** This list has each machine of the job, in the order of the dispatchers and the names. */
  readonly starts: readonly JobStart[];
}

/** This record is the count of the double starts in the records of the machines of one or more dispatchers. */
export interface DoubleStarts {
  /** This field is the format `double-starts/1`. */
  readonly format: typeof DOUBLE_STARTS_FORMAT;
  /** This list has the prefix of each dispatcher with a start, in the order of the prefixes. */
  readonly dispatchers: readonly string[];
  /** This field is the count of the jobs that got a machine. */
  readonly jobs: number;
  /** This field is the count of the jobs that got a machine from two dispatchers or more. The value 0 is the correct value. */
  readonly count: number;
  /** This list has each such job, in the order of the repositories and the job ids. */
  readonly doubles: readonly DoubleStart[];
}

/**
 * This function gives the dispatcher of a machine: the prefix of its name. Each dispatcher has its own prefix, and a prefix has no hyphen.
 *
 * @param machine - The name of the machine
 * @returns The prefix
 */
export function dispatcherOf(machine: string): string {
  const end = machine.indexOf("-");
  return end < 0 ? machine : machine.slice(0, end);
}

/**
 * This function tells if a record shows a machine that a dispatcher asked for a job and that the provider got.
 * A request that failed before the provider made the machine is not a start.
 *
 * @param record - The record of a machine
 * @returns `true` when the record is a start of a job
 */
export function isJobStart(record: MachineMeasure): record is MachineMeasure & { readonly jobId: number } {
  if (record.jobId === undefined || record.asked === null) return false;
  return !(record.end === "provider.failed" && record.made === null);
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * This function counts the double starts: the jobs that got a machine from two dispatchers or more. It is a function with no effect.
 * Each record of a machine names the job that its dispatcher asked the machine for. Records of one machine count one time.
 * Two machines of one job from the same dispatcher are not a double start: the machine of a job that fails gets a new machine.
 *
 * @param records - The records `machine-measure/1` of the dispatchers, in any order
 * @returns The count, with each job that got machines from two dispatchers or more
 */
export function countDoubleStarts(records: readonly MachineMeasure[]): DoubleStarts {
  const jobs = new Map<string, { run: RunKey; jobId: number; starts: Map<string, JobStart> }>();
  const dispatchers = new Set<string>();
  for (const record of records) {
    if (!isJobStart(record)) continue;
    const key = `${foldName(record.run.repository)} ${String(record.jobId)}`;
    const job = jobs.get(key) ?? { run: record.run, jobId: record.jobId, starts: new Map<string, JobStart>() };
    const dispatcher = dispatcherOf(record.machine);
    dispatchers.add(dispatcher);
    job.starts.set(record.machine, { dispatcher, machine: record.machine });
    jobs.set(key, job);
  }
  const doubles: DoubleStart[] = [];
  for (const job of jobs.values()) {
    const starts = [...job.starts.values()].sort((a, b) => byText(a.dispatcher, b.dispatcher) || byText(a.machine, b.machine));
    if (new Set(starts.map((each) => each.dispatcher)).size < 2) continue;
    doubles.push({ run: job.run, jobId: job.jobId, starts });
  }
  doubles.sort((a, b) => byText(foldName(a.run.repository), foldName(b.run.repository)) || a.jobId - b.jobId);
  return {
    format: DOUBLE_STARTS_FORMAT,
    dispatchers: [...dispatchers].sort(byText),
    jobs: jobs.size,
    count: doubles.length,
    doubles,
  };
}
