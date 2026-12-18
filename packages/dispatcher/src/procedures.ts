/**
 * The procedures of the dispatcher service. Each procedure is one typed call of `@procedures/client`: in process, over HTTP, WebSocket, the CLI and MCP.
 *
 * The procedure `dispatcher.status` gives each runner machine, its job and the trust rule of its run, and the jobs that wait or are held.
 * It reads the memory of the dispatcher, and it changes nothing.
 */
import { DISPATCH_STATUS_FORMAT, MACHINE_STATES, type DispatchStatus } from "@mark1russell7/runner-dispatch";
import { defineProcedure, type AnyProcedure, type ProcedureModule } from "@procedures/client";
import * as z from "zod";

/** This constant is the path of the status procedure. */
export const STATUS_PATH: readonly ["dispatcher", "status"] = Object.freeze(["dispatcher", "status"] as const);

/** This type is a source of the status of a dispatcher. A dispatcher of `createDispatcher` has this shape. */
export interface StatusSource {
  /** This method gives the status of the dispatcher. It must change nothing. */
  status(): DispatchStatus;
}

const runKey = z.object({ repository: z.string(), runId: z.number().int().min(1), runAttempt: z.number().int().min(1) }).readonly();
const refusal = z.object({ rule: z.string(), text: z.string() }).readonly();
const admission = z
  .discriminatedUnion("trusted", [
    z.object({ trusted: z.literal(true), repository: z.string(), event: z.string(), actor: z.string(), triggeringActor: z.string() }).readonly(),
    z.object({ trusted: z.literal(false), refusals: z.array(refusal).readonly() }).readonly(),
  ])
  .nullable();
const waitReason = z.enum(["trust", "label", "stop", "provider", "backoff", "capacity", "after"]);

/** This schema is the status record `dispatch-status/1`, as the procedure gives it. */
const statusSchema = z
  .object({
    format: z.literal(DISPATCH_STATUS_FORMAT),
    at: z.number().nullable(),
    stopped: z.boolean().nullable(),
    runners: z
      .array(
        z
          .object({
            machine: z.string(),
            size: z.string(),
            state: z.enum(MACHINE_STATES as unknown as [string, ...string[]]),
            since: z.number(),
            run: runKey,
            job: z.object({ jobId: z.number().int().min(1), status: z.enum(["queued", "in_progress", "completed"]) }).readonly().nullable(),
            trust: admission,
          })
          .readonly(),
      )
      .readonly(),
    queue: z
      .array(
        z
          .object({
            run: runKey,
            jobs: z.number().int().min(0),
            queued: z.array(z.number().int().min(1)).readonly(),
            reason: waitReason,
            held: z.boolean(),
            text: z.string(),
            trust: admission,
          })
          .readonly(),
      )
      .readonly(),
  })
  .readonly();

/** This schema is the input of the status procedure: an empty object. */
const statusInputSchema = z.object({}).strict();

/**
 * This function makes the status procedure of a dispatcher.
 *
 * @param source - The dispatcher, or another source of its status
 * @returns The procedure `dispatcher.status`
 */
export function statusProcedure(source: StatusSource): AnyProcedure {
  return defineProcedure({
    path: [...STATUS_PATH],
    input: statusInputSchema,
    output: statusSchema,
    metadata: {
      title: "Dispatcher status",
      description:
        "This procedure gives each runner machine, its job and the trust rule of its run, and the jobs that wait or are held. It changes nothing.",
      tags: ["runner-dispatch", "status"],
      effects: { reads: ["runner-dispatch"], writes: [], idempotent: true, destructive: false },
    },
    handler: () => source.status() as z.infer<typeof statusSchema>,
  }) as AnyProcedure;
}

/**
 * This function makes the procedure module of a dispatcher. A host, for example `callerOf` or a peer, registers it.
 *
 * @param source - The dispatcher, or another source of its status
 * @returns The module `dispatcher`, with the procedure `dispatcher.status`
 */
export function dispatcherModule(source: StatusSource): ProcedureModule {
  return { name: "dispatcher", procedures: [statusProcedure(source)] };
}
