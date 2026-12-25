/**
 * The count of the double starts as a procedure and as a metric.
 *
 * A double start is a job that had machines of two dispatchers or more at one time. The count comes from the records `machine-measure/1`
 * in the logs of the dispatchers. The value 0 is the correct value. A count over 0 is an alert.
 * A count with no join has no data: the logs have the starts of fewer than two dispatchers. The gauge of the count then gives no value.
 */
import { countDoubleStarts, DOUBLE_STARTS_FORMAT, type DoubleStarts } from "@mark1russell7/runner-dispatch";
import { defineProcedure, type AnyProcedure, type ProcedureModule } from "@procedures/client";
import * as z from "zod";
import { compareRunnersProcedure } from "./compare.ts";
import { lostMachinesProcedure } from "./lost-machines.ts";
import { recordsOfLogs } from "./measures-cli.ts";
import { isJoined } from "./telemetry.ts";

/** This constant is the path of the procedure of the count. */
export const DOUBLE_STARTS_PATH: readonly ["measures", "doubleStarts"] = Object.freeze(["measures", "doubleStarts"] as const);

/** This constant is the most log texts of one call. */
export const DOUBLE_STARTS_LOGS_MAX = 64;

/** This record is the count of the logs, with the counts of the lines that the count does not use. */
export interface LogDoubleStarts {
  /** This field is the count of the double starts. */
  readonly starts: DoubleStarts;
  /** This field is `true` when the count joins the starts of two dispatchers or more. When it is `false`, the count has no data. */
  readonly joined: boolean;
  /** This field is the count of the lines that are not JSON, and of the records with a wrong field. */
  readonly bad: number;
  /** This field is the count of the records that are in the logs two times or more, after the first one. */
  readonly repeated: number;
}

/**
 * This function counts the double starts in the texts of the logs of the dispatchers. It is a function with no effect.
 * The order of the texts has no effect, and two copies of one log count one time.
 *
 * @param texts - The texts of the logs, with one JSON value on each line
 * @returns The count, and the counts of the lines that it does not use
 */
export function doubleStartsOfLogs(texts: readonly string[]): LogDoubleStarts {
  const records = recordsOfLogs(texts);
  const starts = countDoubleStarts(records.machines);
  return { starts, joined: isJoined(starts), bad: records.bad, repeated: records.repeated };
}

const runKey = z.object({ repository: z.string(), runId: z.number().int().min(1), runAttempt: z.number().int().min(1) }).readonly();

/** This schema is the record `double-starts/1`, with the counts of the lines that the count does not use. */
const outputSchema = z
  .object({
    starts: z
      .object({
        format: z.literal(DOUBLE_STARTS_FORMAT),
        dispatchers: z.array(z.string()).readonly(),
        jobs: z.number().int().min(0),
        count: z.number().int().min(0),
        unproven: z.number().int().min(0),
        doubles: z
          .array(
            z
              .object({
                run: runKey,
                jobId: z.number().int().min(1),
                starts: z.array(z.object({ dispatcher: z.string(), machine: z.string() }).readonly()).min(2).readonly(),
              })
              .readonly(),
          )
          .readonly(),
      })
      .readonly(),
    joined: z.boolean(),
    bad: z.number().int().min(0),
    repeated: z.number().int().min(0),
  })
  .readonly();

/** This schema is the input of the procedure: the texts of the logs of the dispatchers. */
const inputSchema = z.object({ logs: z.array(z.string()).min(1).max(DOUBLE_STARTS_LOGS_MAX) }).strict();

/**
 * This function makes the procedure of the count of the double starts. It reads only its input.
 *
 * @returns The procedure `measures.doubleStarts`
 */
export function doubleStartsProcedure(): AnyProcedure {
  return defineProcedure({
    path: [...DOUBLE_STARTS_PATH],
    input: inputSchema,
    output: outputSchema,
    metadata: {
      title: "Double starts",
      description:
        "This procedure counts the jobs that had machines of two dispatchers or more at one time, from the logs of the dispatchers. The value 0 is the correct value.",
      tags: ["runner-dispatch", "measures"],
      effects: { reads: [], writes: [], idempotent: true, destructive: false },
    },
    handler: ({ logs }: z.infer<typeof inputSchema>) => doubleStartsOfLogs(logs) as z.infer<typeof outputSchema>,
  }) as AnyProcedure;
}

/**
 * This function makes the procedure module of the measures. A host, for example `callerOf` or a peer, registers it.
 *
 * @returns The module `measures`, with the procedures `measures.doubleStarts`, `measures.compareRunners` and `measures.lostMachines`
 */
export function measuresModule(): ProcedureModule {
  return { name: "measures", procedures: [doubleStartsProcedure(), compareRunnersProcedure(), lostMachinesProcedure()] };
}
