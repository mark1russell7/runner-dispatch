/**
 * The live count of the double starts of two dispatchers or more.
 *
 * Each dispatcher keeps its last starts in memory, and the procedure `dispatcher.starts` gives them on its status host.
 * A dispatcher with the field `doubleStarts` reads the starts of its peers, and it counts the jobs that two of them started at one time.
 * A pass starts a read, and it does not wait for the read. A peer with no answer gives no starts, thus the count has no join with it.
 */
import { diagnostics } from "@mark1russell7/otel-ts/log";
import { countDoubleStarts, isJobStart, isMachineMeasure, MACHINE_MEASURE_FORMAT, type DoubleStarts, type MachineMeasure, type MeasureNote } from "@mark1russell7/runner-dispatch";
import { Client, defineProcedure, HttpTransport, ms, pathToMethod, tracingInterceptor, type AnyProcedure } from "@procedures/client";
import * as z from "zod";
import { METER_NAME } from "./telemetry.ts";

/** This constant is the path of the procedure of the starts. */
export const STARTS_PATH: readonly ["dispatcher", "starts"] = Object.freeze(["dispatcher", "starts"] as const);

/** This constant is the most starts that a dispatcher keeps. The oldest start goes first. */
export const STARTS_MAX = 512;

/** This constant is the shortest time between two reads of the peers, in milliseconds. */
export const PEERS_READ_MS = 60_000;

/** This constant is the longest time of the read of one peer, in milliseconds. */
export const PEER_TIMEOUT_MS = 5_000;

/** This type is a source of the starts of a dispatcher. */
export interface StartSource {
  /** This method gives the records of the last starts. It must change nothing. */
  starts(): readonly MachineMeasure[];
}

/** This type is the memory of the last starts of a dispatcher. */
export interface StartBook extends StartSource {
  /** This method reads the measures of one pass. */
  note(note: Pick<MeasureNote, "state" | "machines">): void;
}

/**
 * This function makes the memory of the last starts of a dispatcher: its open machines, and its last closed machines.
 *
 * @param most - The most starts that the memory keeps
 * @returns The memory
 */
export function startBook(most: number = STARTS_MAX): StartBook {
  let closed: readonly MachineMeasure[] = [];
  let open: readonly MachineMeasure[] = [];
  return {
    note({ state, machines }) {
      closed = [...closed, ...machines.filter(isJobStart)].slice(-most);
      open = state.machines.filter(isJobStart);
    },
    starts: () => [...closed, ...open].slice(-most),
  };
}

const record = z.looseObject({ format: z.literal(MACHINE_MEASURE_FORMAT), machine: z.string() }).refine((value) => isMachineMeasure(value), { error: "The record is not a machine-measure/1." });
const startsSchema = z.array(record).max(STARTS_MAX).readonly();

/**
 * This function makes the procedure of the last starts of a dispatcher.
 *
 * @param source - The memory of the starts
 * @returns The procedure `dispatcher.starts`
 */
export function startsProcedure(source: StartSource): AnyProcedure {
  return defineProcedure({
    path: [...STARTS_PATH],
    input: z.object({}).strict(),
    output: startsSchema,
    metadata: {
      title: "Dispatcher starts",
      description: "This procedure gives the record of each machine that the dispatcher started for a job in the last time. A peer counts the double starts from it. It changes nothing.",
      tags: ["runner-dispatch", "measures"],
      effects: { reads: ["runner-dispatch"], writes: [], idempotent: true, destructive: false },
    },
    handler: () => source.starts() as unknown as z.infer<typeof startsSchema>,
  }) as AnyProcedure;
}

/** This type reads the starts of one peer from the base URL of its status host. */
export type PeerStarts = (url: string) => Promise<unknown>;

/**
 * This function reads the starts of one peer over HTTP, with one span for the call.
 *
 * @param url - The base URL of the status host of the peer, for example `http://192.0.2.7:9465/api`
 * @returns The answer of the peer
 */
export const peerStarts: PeerStarts = (url) => {
  const client = new Client({ transport: new HttpTransport({ baseUrl: url, timeout: ms(PEER_TIMEOUT_MS) }) });
  return client.call<object, unknown>(pathToMethod([...STARTS_PATH]), {}, { interceptors: [tracingInterceptor({ onSpan: () => {} })] });
};

/** These are the options of the live count. */
export interface DoubleStartWatchOptions {
  /** This list has the base URL of the status host of each peer. */
  readonly peers: readonly string[];
  /** This field is the memory of the starts of this dispatcher. */
  readonly own: StartSource;
  /** This function reads the starts of one peer. The default is `peerStarts`. */
  readonly read?: PeerStarts | undefined;
  /** This function gets the text of each fault: a read that failed, and each new double start. */
  readonly problem: (text: string) => void;
}

/** This type is the live count of the double starts. */
export interface DoubleStartWatch {
  /**
   * This method starts a read of the peers when the last read is `PEERS_READ_MS` old. It does not wait for the read.
   *
   * @param at - The time of the pass, in milliseconds
   */
  note(at: number): void;
  /** This method gives the last count, or `null` before the first count. */
  last(): DoubleStarts | null;
  /** This method waits until the read in work has its end. */
  settled(): Promise<void>;
}

/**
 * This function makes the live count of the double starts of a dispatcher and its peers.
 *
 * @param options - The peers, the starts of this dispatcher and the reader of the faults
 * @returns The live count
 */
export function doubleStartWatch(options: DoubleStartWatchOptions): DoubleStartWatch {
  const read = options.read ?? peerStarts;
  const diagnostic = diagnostics(METER_NAME);
  const told = new Set<string>();
  let last: DoubleStarts | null = null;
  let due = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | null = null;

  const startsOf = async (url: string): Promise<readonly MachineMeasure[]> => {
    try {
      const answer = await read(url);
      if (!Array.isArray(answer) || !answer.every(isMachineMeasure)) throw new TypeError("The answer is not a list of machine-measure/1.");
      return answer;
    } catch (error) {
      const text = `The read of the starts of the peer ${url} failed: ${error instanceof Error ? error.message : String(error)}`;
      diagnostic.error(text, error);
      options.problem(text);
      return [];
    }
  };

  const count = async (): Promise<void> => {
    const peers = await Promise.all(options.peers.map(startsOf));
    last = countDoubleStarts([...options.own.starts(), ...peers.flat()]);
    for (const each of last.doubles) {
      const key = each.starts.map((start) => start.machine).join(" ");
      if (told.has(key)) continue;
      told.add(key);
      options.problem(`The job ${String(each.jobId)} of the run ${String(each.run.runId)} of ${each.run.repository} has machines of two dispatchers: ${each.starts.map((start) => start.machine).join(", ")}.`);
    }
    // The set keeps only the double starts of the last count, thus it does not grow.
    const keys = new Set(last.doubles.map((each) => each.starts.map((start) => start.machine).join(" ")));
    for (const key of told) if (!keys.has(key)) told.delete(key);
  };

  return {
    note(at) {
      if (running !== null || at < due) return;
      due = at + PEERS_READ_MS;
      running = count().finally(() => {
        running = null;
      });
    },
    last: () => last,
    async settled() {
      await running;
    },
  };
}
