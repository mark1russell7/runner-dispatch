/**
 * The procedure `proxmox.drill`. It is one typed call of `@procedures/client`, and the command `runner-dispatch-drill` uses it in process.
 *
 * The service of the dispatcher does not serve it, because the drill stops the API of its node.
 */
import { defineProcedure, type AnyProcedure, type ProcedureModule } from "@procedures/client";
import * as z from "zod";
import { DRILL_CUTS, DRILL_FORMAT, type DrillRecord } from "./drill.ts";

/** This constant is the path of the procedure of the drill. */
export const DRILL_PATH: readonly ["proxmox", "drill"] = Object.freeze(["proxmox", "drill"] as const);

/** This schema is the record `proxmox-drill/1`. */
const recordSchema = z.object({
  format: z.literal(DRILL_FORMAT),
  ok: z.boolean(),
  cells: z.array(
    z.object({
      cut: z.enum(DRILL_CUTS as ["clone", "start", "delete"]).nullable(),
      ok: z.boolean(),
      ended: z.boolean(),
      operatingMs: z.number().nullable(),
      removedMs: z.number().nullable(),
      stopped: z.boolean(),
      reached: z.boolean(),
      replied: z.boolean(),
      seen: z.array(z.number()),
      left: z.array(z.number()),
      problems: z.array(z.string()),
    }),
  ),
});

/**
 * This function makes the module with the procedure of the drill.
 *
 * @param drill - The function that does the drill on its node
 * @returns The module
 */
export function drillModule(drill: () => Promise<DrillRecord>): ProcedureModule {
  return {
    name: "proxmox",
    procedures: [
      defineProcedure({
        path: [...DRILL_PATH],
        input: z.object({}),
        output: recordSchema,
        metadata: {
          title: "Drill of the Proxmox provider",
          description: "This procedure makes, starts and removes machines on a test node of Proxmox VE. It stops the API of the node in the middle of some requests.",
          tags: ["runner-dispatch", "proxmox", "drill"],
          effects: { reads: ["proxmox"], writes: ["proxmox"], idempotent: false, destructive: true },
        },
        handler: async () => (await drill()) as z.infer<typeof recordSchema>,
      }) as AnyProcedure,
    ],
  };
}
