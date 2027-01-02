/**
 * The comparison of the one-job machines with the runners that stay, as a procedure.
 *
 * The two kinds do the same jobs of the same commits for some days. The comparison then tells the difference of the time in the queue
 * and on the runner, and each job whose result differs.
 */
import { compareRunners, jobsOfPages, RUNNER_COMPARISON_FORMAT, type RunnerComparison, type RunnerKinds } from "@mark1russell7/runner-dispatch";
import { defineProcedure, type AnyProcedure } from "@procedures/client";
import * as z from "zod";
import { recordsOfLogs } from "./log-records.ts";

/** This constant is the path of the procedure of the comparison. */
export const COMPARE_RUNNERS_PATH: readonly ["measures", "compareRunners"] = Object.freeze(["measures", "compareRunners"] as const);

/** This constant is the most log texts of one call. */
export const COMPARE_LOGS_MAX = 64;

/** This record is the comparison, with the counts of the entries and of the lines that it does not use. */
export interface PagesComparison {
  readonly comparison: RunnerComparison;
  /** This field is the count of the entries with a missing or wrong field, for example a job that is not completed. */
  readonly bad: number;
  /** This field is the count of the lines of the logs that are not JSON, and of the records with a wrong field. */
  readonly badLines: number;
}

/**
 * This function compares the two kinds of runners from the pages of the jobs. It is a function with no effect.
 *
 * @param pages - The pages of the API of GitHub, from JSON
 * @param kinds - The label of each kind
 * @param logs - The texts of the logs of the dispatchers. With them, the comparison has the spares and the new clones apart
 * @returns The comparison
 */
export function comparePages(pages: readonly unknown[], kinds: RunnerKinds, logs?: readonly string[]): PagesComparison {
  const { jobs, bad } = jobsOfPages(pages);
  const records = logs === undefined ? undefined : recordsOfLogs(logs);
  return { comparison: compareRunners(jobs, kinds, records?.machines), bad, badLines: records?.bad ?? 0 };
}

const time = z.object({ oneJob: z.number(), stays: z.number(), difference: z.number(), low: z.number(), high: z.number() }).readonly();
const count = z.number().int().min(0);
const start = z.object({ pairs: count, different: count, wait: time.nullable(), run: time.nullable() }).readonly();

/** This schema is the record `runner-comparison/1`, with the counts of the entries and of the lines that the comparison does not use. */
const outputSchema = z
  .object({
    comparison: z
      .object({
        format: z.literal(RUNNER_COMPARISON_FORMAT),
        pairs: count,
        commits: count,
        period: z.object({ from: z.number(), to: z.number() }).readonly().nullable(),
        alone: z.object({ oneJob: count, stays: count }).readonly(),
        wait: time.nullable(),
        run: time.nullable(),
        different: z
          .array(z.object({ repository: z.string(), commit: z.string(), workflow: z.string(), name: z.string(), oneJob: z.string(), stays: z.string() }).readonly())
          .readonly(),
        starts: z.object({ spare: start, fresh: start, unknown: count }).readonly().optional(),
      })
      .readonly(),
    bad: count,
    badLines: count,
  })
  .readonly();

/** This schema is the input of the procedure: the pages of the jobs, the label of each kind, and the optional logs of the dispatchers. */
const inputSchema = z
  .object({ pages: z.array(z.unknown()).min(1), oneJob: z.string().min(1), stays: z.string().min(1), logs: z.array(z.string()).min(1).max(COMPARE_LOGS_MAX).optional() })
  .strict()
  .refine((input) => input.oneJob.toLowerCase() !== input.stays.toLowerCase(), "The two kinds of runners have the same label.");

/**
 * This function makes the procedure of the comparison. It reads only its input.
 *
 * @returns The procedure `measures.compareRunners`
 */
export function compareRunnersProcedure(): AnyProcedure {
  return defineProcedure({
    path: [...COMPARE_RUNNERS_PATH],
    input: inputSchema,
    output: outputSchema,
    metadata: {
      title: "One-job machines and runners that stay",
      description:
        "This procedure compares the time in the queue, the time on the runner and the results of the same jobs on two kinds of runners, from the pages of the jobs of GitHub. With the logs of the dispatchers, it compares the spares and the new clones apart.",
      tags: ["runner-dispatch", "measures"],
      effects: { reads: [], writes: [], idempotent: true, destructive: false },
    },
    handler: ({ pages, oneJob, stays, logs }: z.infer<typeof inputSchema>) => comparePages(pages, { oneJob, stays }, logs) as z.infer<typeof outputSchema>,
  }) as AnyProcedure;
}
