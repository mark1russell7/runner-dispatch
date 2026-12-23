/**
 * The comparison of the one-job machines with the runners that stay, as a procedure.
 *
 * The two kinds do the same jobs of the same commits for some days. The comparison then tells the difference of the time in the queue
 * and on the runner, and each job whose result differs.
 */
import { compareRunners, jobsOfPages, RUNNER_COMPARISON_FORMAT, type RunnerComparison, type RunnerKinds } from "@mark1russell7/runner-dispatch";
import { defineProcedure, type AnyProcedure } from "@procedures/client";
import * as z from "zod";

/** This constant is the path of the procedure of the comparison. */
export const COMPARE_RUNNERS_PATH: readonly ["measures", "compareRunners"] = Object.freeze(["measures", "compareRunners"] as const);

/** This record is the comparison, with the count of the entries that it does not use. */
export interface PagesComparison {
  readonly comparison: RunnerComparison;
  /** This field is the count of the entries with a missing or wrong field, for example a job that is not completed. */
  readonly bad: number;
}

/**
 * This function compares the two kinds of runners from the pages of the jobs. It is a function with no effect.
 *
 * @param pages - The pages of the API of GitHub, from JSON
 * @param kinds - The label of each kind
 * @returns The comparison
 */
export function comparePages(pages: readonly unknown[], kinds: RunnerKinds): PagesComparison {
  const { jobs, bad } = jobsOfPages(pages);
  return { comparison: compareRunners(jobs, kinds), bad };
}

const time = z.object({ oneJob: z.number(), stays: z.number(), difference: z.number(), low: z.number(), high: z.number() }).readonly();
const count = z.number().int().min(0);

/** This schema is the record `runner-comparison/1`, with the count of the entries that the comparison does not use. */
const outputSchema = z
  .object({
    comparison: z
      .object({
        format: z.literal(RUNNER_COMPARISON_FORMAT),
        pairs: count,
        commits: count,
        alone: z.object({ oneJob: count, stays: count }).readonly(),
        wait: time.nullable(),
        run: time.nullable(),
        different: z
          .array(z.object({ repository: z.string(), commit: z.string(), workflow: z.string(), name: z.string(), oneJob: z.string(), stays: z.string() }).readonly())
          .readonly(),
      })
      .readonly(),
    bad: count,
  })
  .readonly();

/** This schema is the input of the procedure: the pages of the jobs and the label of each kind. */
const inputSchema = z
  .object({ pages: z.array(z.unknown()).min(1), oneJob: z.string().min(1), stays: z.string().min(1) })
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
        "This procedure compares the time in the queue, the time on the runner and the results of the same jobs on two kinds of runners, from the pages of the jobs of GitHub.",
      tags: ["runner-dispatch", "measures"],
      effects: { reads: [], writes: [], idempotent: true, destructive: false },
    },
    handler: ({ pages, oneJob, stays }: z.infer<typeof inputSchema>) => comparePages(pages, { oneJob, stays }) as z.infer<typeof outputSchema>,
  }) as AnyProcedure;
}
