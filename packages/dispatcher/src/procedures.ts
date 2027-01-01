/**
 * The procedures of the dispatcher service. Each procedure is one typed call of `@procedures/client`: in process, over HTTP, WebSocket, the CLI and MCP.
 *
 * The procedure `dispatcher.status` gives each runner machine, its job and the trust rule of its run, and the jobs that wait or are held.
 * It also gives the live capacity.
 * The procedure `dispatcher.alarms` gives the value, the threshold and the state of each alarm.
 * The procedure `dispatcher.starts` gives the last starts, thus a peer can count the double starts.
 * Each of them reads the memory of the dispatcher, and it changes nothing.
 */
import { ALARM_KINDS, ALARM_RULES, DISPATCH_STATUS_FORMAT, MACHINE_STATES, type AlarmKind, type DispatchStatus } from "@mark1russell7/runner-dispatch";
import { defineProcedure, type AnyProcedure, type ProcedureModule } from "@procedures/client";
import * as z from "zod";
import { startsProcedure, type StartSource } from "./starts.ts";
import type { AlarmValues } from "./telemetry.ts";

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
const waitReason = z.enum(["trust", "label", "stop", "provider", "backoff", "capacity", "slots", "after", "claim", "arbiter", "leftover"]);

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
    capacity: z.number().int().min(1).optional(),
    doubleStarts: z
      .object({ count: z.number().int().min(0), dispatchers: z.array(z.string()).readonly() })
      .readonly()
      .nullable()
      .optional(),
    slots: z
      .object({
        grant: z.object({ epoch: z.number().int().min(0), seq: z.number().int().min(0), slots: z.number().int().min(0) }).readonly().nullable(),
        used: z.number().int().min(0).nullable(),
      })
      .readonly()
      .optional(),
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
        "This procedure gives the capacity, each runner machine, its job and the trust rule of its run, and the jobs that wait or are held. It changes nothing.",
      tags: ["runner-dispatch", "status"],
      effects: { reads: ["runner-dispatch"], writes: [], idempotent: true, destructive: false },
    },
    handler: () => source.status() as z.infer<typeof statusSchema>,
  }) as AnyProcedure;
}

/** This constant is the path of the procedure of the alarms. */
export const ALARMS_PATH: readonly ["dispatcher", "alarms"] = Object.freeze(["dispatcher", "alarms"] as const);

/** This type is a source of the values of the alarms. A prepared program has this shape. */
export interface AlarmSource {
  /** This method gives the value of each alarm after the last pass. It must change nothing. */
  alarms(): AlarmValues;
}

/** This record is the state of one alarm. */
export interface AlarmStatus {
  /** This field names the alarm. */
  readonly kind: AlarmKind;
  /** This field is `true` while the value is the threshold or more. */
  readonly on: boolean;
  /** This field is the value of the alarm: a count of machines, or a time in seconds. */
  readonly value: number;
  /** This field is the threshold of the alarm. */
  readonly threshold: number;
}

const alarmsSchema = z
  .array(z.object({ kind: z.enum(ALARM_KINDS as readonly [AlarmKind, ...AlarmKind[]]), on: z.boolean(), value: z.number().min(0), threshold: z.number().min(0) }).readonly())
  .readonly();

/**
 * This function makes the procedure of the alarms. It reads only the source.
 *
 * @param source - The prepared program, or another source of the values
 * @returns The procedure `dispatcher.alarms`
 */
export function alarmsProcedure(source: AlarmSource): AnyProcedure {
  return defineProcedure({
    path: [...ALARMS_PATH],
    input: statusInputSchema,
    output: alarmsSchema,
    metadata: {
      title: "Dispatcher alarms",
      description:
        "This procedure gives the value, the threshold and the state of each alarm: machines with no registration, and jobs that wait with no completed job. It changes nothing.",
      tags: ["runner-dispatch", "alarms"],
      effects: { reads: ["runner-dispatch"], writes: [], idempotent: true, destructive: false },
    },
    handler: () => {
      const values = source.alarms();
      return ALARM_KINDS.map((kind): AlarmStatus => ({ kind, on: values[kind] >= ALARM_RULES[kind], value: values[kind], threshold: ALARM_RULES[kind] }));
    },
  }) as AnyProcedure;
}

/**
 * This function makes the procedure module of a dispatcher. A host, for example `callerOf` or a peer, registers it.
 *
 * @param source - The dispatcher, or another source of its status
 * @param alarms - The source of the alarms. Without it, the module does not have the procedure `dispatcher.alarms`.
 * @param starts - The memory of the last starts. Without it, the module does not have the procedure `dispatcher.starts`.
 * @returns The module `dispatcher`, with the procedures of its sources
 */
export function dispatcherModule(source: StatusSource, alarms?: AlarmSource, starts?: StartSource): ProcedureModule {
  return {
    name: "dispatcher",
    procedures: [statusProcedure(source), ...(alarms === undefined ? [] : [alarmsProcedure(alarms)]), ...(starts === undefined ? [] : [startsProcedure(starts)])],
  };
}
