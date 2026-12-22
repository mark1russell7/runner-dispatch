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

/** This record is one job that had machines of two dispatchers or more at one time. */
export interface DoubleStart {
  /** This field is the run of the job. */
  readonly run: RunKey;
  /** This field is the id of the job. */
  readonly jobId: number;
  /** This list has each machine of the job that was there together with a machine of another dispatcher. Its order is by dispatcher, then by name. */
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
  /** This field is the count of the jobs that had machines of two dispatchers or more at one time. The value 0 is the correct value. */
  readonly count: number;
  /**
   * This field is the count of the double starts that the records cannot prove: a record of the job has no field `epoch`.
   * Its times are then on the clock of one process, and the count takes the two machines as machines of one time.
   */
  readonly unproven: number;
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

/** This record is a start with the wall times of the life of its machine. The times are `null` when the record has no field `epoch`. */
interface Life extends JobStart {
  readonly span: { readonly from: number; readonly to: number } | null;
}

/**
 * This function gives the wall times of the life of a machine: from its request to its end. A machine with no end is there from its request on.
 * The end is the time that the provider showed the machine as not there, or else the end of its work.
 *
 * @param record - The record of a start
 * @returns The first and the last wall time in milliseconds, or `null` when the record has no field `epoch` or no time of the request
 */
export function lifetimeOf(record: MachineMeasure): { readonly from: number; readonly to: number } | null {
  if (record.epoch === undefined || record.asked === null) return null;
  const from = record.epoch + record.asked;
  const end = record.destroyed?.at ?? record.ended?.at;
  return { from, to: end === undefined ? Number.POSITIVE_INFINITY : Math.max(from, record.epoch + end) };
}

/** This function tells if two machines were there at one time. A life with no wall times can be at each time. */
const together = (a: Life, b: Life): boolean => a.span === null || b.span === null || (a.span.from < b.span.to && b.span.from < a.span.to);

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * This function counts the double starts: the jobs that had machines of two dispatchers or more at one time. It is a function with no effect.
 * Each record of a machine names the job that its dispatcher asked the machine for. Records of one machine count one time.
 * Two machines of one job from the same dispatcher are not a double start: the machine of a job that fails gets a new machine.
 *
 * Two machines with lives that do not overlap are also not a double start. The second dispatcher took the job after the machine of the first ended.
 * The lives are on the wall clock (`lifetimeOf`). A record with no field `epoch` cannot show that its life does not overlap, thus the count keeps it.
 *
 * @param records - The records `machine-measure/1` of the dispatchers, in any order
 * @returns The count, with each job that had machines of two dispatchers or more at one time
 */
export function countDoubleStarts(records: readonly MachineMeasure[]): DoubleStarts {
  const jobs = new Map<string, { run: RunKey; jobId: number; starts: Map<string, Life> }>();
  const dispatchers = new Set<string>();
  for (const record of records) {
    if (!isJobStart(record)) continue;
    const key = `${foldName(record.run.repository)} ${String(record.jobId)}`;
    const job = jobs.get(key) ?? { run: record.run, jobId: record.jobId, starts: new Map<string, Life>() };
    const dispatcher = dispatcherOf(record.machine);
    dispatchers.add(dispatcher);
    // The end of a life can come in a later copy of the record. Thus the copy with the earliest end stays, in each order of the records.
    const span = lifetimeOf(record);
    const known = job.starts.get(record.machine)?.span ?? null;
    job.starts.set(record.machine, { dispatcher, machine: record.machine, span: known !== null && (span === null || known.to <= span.to) ? known : span });
    jobs.set(key, job);
  }
  const doubles: DoubleStart[] = [];
  let unproven = 0;
  for (const job of jobs.values()) {
    const lives = [...job.starts.values()];
    const others = (life: Life): Life[] => lives.filter((each) => each.dispatcher !== life.dispatcher && together(life, each));
    const double = lives.filter((life) => others(life).length > 0);
    if (double.length === 0) continue;
    const proven = (life: Life): boolean => life.span !== null && others(life).some((each) => each.span !== null);
    if (!double.some(proven)) unproven += 1;
    const starts = double.map(({ dispatcher, machine }): JobStart => ({ dispatcher, machine })).sort((a, b) => byText(a.dispatcher, b.dispatcher) || byText(a.machine, b.machine));
    doubles.push({ run: job.run, jobId: job.jobId, starts });
  }
  doubles.sort((a, b) => byText(foldName(a.run.repository), foldName(b.run.repository)) || a.jobId - b.jobId);
  return {
    format: DOUBLE_STARTS_FORMAT,
    dispatchers: [...dispatchers].sort(byText),
    jobs: jobs.size,
    count: doubles.length,
    unproven,
    doubles,
  };
}
