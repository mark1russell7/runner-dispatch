/**
 * The machines that went away while they did a job, as a procedure.
 *
 * GitHub ends such a job after some minutes with no failed step and no log. The jobs of the run and the memory of an earlier run
 * tell the probable cause.
 */
import { lostMachines, lostMachineText, machineJobsOfPages, type JobMemory, type LostMachine } from "@mark1russell7/runner-dispatch";
import { defineProcedure, type AnyProcedure } from "@procedures/client";
import * as z from "zod";

/** This constant is the path of the procedure of the lost machines. */
export const LOST_MACHINES_PATH: readonly ["measures", "lostMachines"] = Object.freeze(["measures", "lostMachines"] as const);

/** This record is the memory of one job from an earlier run. */
export interface NamedJobMemory extends JobMemory {
  /** This field is the name of the job, as GitHub gives it. */
  readonly job: string;
}

/** This record has the lost machines of a run, and the count of the entries that the procedure does not use. */
export interface LostMachinesReport {
  /** This list has each lost machine, with the text of its report. */
  readonly lost: readonly (LostMachine & { readonly text: string })[];
  /** This field is the count of the jobs with a runner and an end. A value of 0 tells that the pages show nothing. */
  readonly jobs: number;
  /** This field is the count of the wrong entries of the pages. */
  readonly bad: number;
}

/**
 * This function gives the lost machines of a run from the pages of its jobs. It is a function with no effect.
 *
 * @param pages - The pages of the API of GitHub for one run, from JSON
 * @param memory - The memory of the jobs from an earlier run. The last record of a name counts.
 * @returns The lost machines and the counts
 */
export function lostMachinesOfPages(pages: readonly unknown[], memory: readonly NamedJobMemory[] = []): LostMachinesReport {
  const { jobs, bad } = machineJobsOfPages(pages);
  const known = new Map(memory.map(({ job, peakMb, limitMb }) => [job, { peakMb, limitMb }]));
  const lost = lostMachines(jobs, { memoryOf: (job) => known.get(job.name) });
  return { lost: lost.map((each) => ({ ...each, text: lostMachineText(each) })), jobs: jobs.length, bad };
}

const count = z.number().int().min(0);
const size = z.number().min(0);

const outputSchema = z
  .object({
    lost: z
      .array(z.object({ job: z.string(), runner: z.string(), at: z.number(), cause: z.enum(["memory", "power", "network", "unknown"]), why: z.string(), text: z.string() }).readonly())
      .readonly(),
    jobs: count,
    bad: count,
  })
  .readonly();

/** This schema is the input of the procedure: the pages of the jobs of one run, and the memory of an earlier run. */
const inputSchema = z
  .object({
    pages: z.array(z.unknown()).min(1),
    memory: z.array(z.object({ job: z.string().min(1), peakMb: size, limitMb: size }).strict()).optional(),
  })
  .strict();

/**
 * This function makes the procedure of the lost machines. It reads only its input.
 *
 * @returns The procedure `measures.lostMachines`
 */
export function lostMachinesProcedure(): AnyProcedure {
  return defineProcedure({
    path: [...LOST_MACHINES_PATH],
    input: inputSchema,
    output: outputSchema,
    metadata: {
      title: "Lost machines",
      description:
        "This procedure gives each runner machine that went away in a run, with its probable cause: the memory, the power, the network or not known. Its input is the pages of the jobs of GitHub.",
      tags: ["runner-dispatch", "measures"],
      effects: { reads: [], writes: [], idempotent: true, destructive: false },
    },
    handler: ({ pages, memory }: z.infer<typeof inputSchema>) => lostMachinesOfPages(pages, memory) as z.infer<typeof outputSchema>,
  }) as AnyProcedure;
}
