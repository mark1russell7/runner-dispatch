/**
 * The reader of the records of the measures in the log lines of the dispatchers.
 */
import { foldName, isJobMeasure, isMachineMeasure, type JobMeasure, type MachineMeasure } from "@mark1russell7/runner-dispatch";

/** This record has the records of a log, and the counts of the lines that the summary does not use. */
export interface LogRecords {
  readonly machines: readonly MachineMeasure[];
  readonly jobs: readonly JobMeasure[];
  /** This field is the count of the lines that are not JSON, and of the records with a wrong field. */
  readonly bad: number;
  /** This field is the count of the records that are in the logs two times or more, after the first one. */
  readonly repeated: number;
}

/** This type has the two fields of a log line that the command reads. */
interface LineFields {
  readonly event?: unknown;
  readonly record?: unknown;
}

const lineFields = (value: unknown): LineFields | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as LineFields) : null;

/**
 * This function takes the records of the measures from the texts of logs. It is a function with no effect.
 * A line of another event is not a record. A machine is a record one time, and so is a job.
 * Thus two logs of the same program, or a log of two starts, do not count a record two times.
 *
 * @param texts - The texts of the logs, with one JSON value on each line
 * @returns The records, and the counts of the lines that the summary does not use
 */
export function recordsOfLogs(texts: readonly string[]): LogRecords {
  const machines = new Map<string, MachineMeasure>();
  const jobs = new Map<string, JobMeasure>();
  let bad = 0;
  let repeated = 0;
  for (const text of texts) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === "") continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        bad += 1;
        continue;
      }
      const fields = lineFields(value);
      if (fields === null || (fields.event !== "machine-measure" && fields.event !== "job-measure")) continue;
      const record = fields.record;
      if (fields.event === "machine-measure") {
        if (!isMachineMeasure(record)) bad += 1;
        else if (machines.has(record.machine)) repeated += 1;
        else machines.set(record.machine, record);
        continue;
      }
      if (!isJobMeasure(record)) {
        bad += 1;
        continue;
      }
      const key = JSON.stringify([foldName(record.repository), record.runId, record.runAttempt, record.jobId]);
      if (jobs.has(key)) repeated += 1;
      else jobs.set(key, record);
    }
  }
  return { machines: [...machines.values()], jobs: [...jobs.values()], bad, repeated };
}
