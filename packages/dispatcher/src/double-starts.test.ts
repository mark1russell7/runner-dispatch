import { DOUBLE_STARTS_FORMAT, MACHINE_MEASURE_FORMAT, type DoubleStarts, type MachineMeasure } from "@mark1russell7/runner-dispatch";
import { callerOf, metricsInterceptor, tracingInterceptor, type InvocationSpan } from "@procedures/client";
import { describe, expect, it } from "vitest";
import {
  DOUBLE_STARTS_LOGS_MAX,
  DOUBLE_STARTS_PATH,
  doubleStartsOfLogs,
  doubleStartsProcedure,
  measuresModule,
  type LogDoubleStarts,
} from "./double-starts.ts";
import { DOUBLE_STARTS_DISPATCHERS_METRIC, DOUBLE_STARTS_METRIC, observeDoubleStarts, type GaugeMeter, type GaugeResult } from "./telemetry.ts";

/** This function gives the log line of a machine that a dispatcher asked for a job, as the program writes it. */
const started = (machine: string, jobId: number): string => {
  const record: MachineMeasure = {
    format: MACHINE_MEASURE_FORMAT,
    machine,
    size: "small",
    run: { repository: "octo/app", runId: 100, runAttempt: 1 },
    asked: 1_000,
    jobId,
    made: { after: 1_000, at: 31_000 },
    registered: null,
    started: null,
    ended: { after: 31_000, at: 41_000 },
    end: "job.none",
    destroyed: { after: 41_000, at: 51_000 },
  };
  return JSON.stringify({ event: "machine-measure", record, spans: {} });
};

/** The fixtures: the logs of the two dispatchers with one job id in each, and with no such job id. */
const ONE = [[started("rda-100-1-00000000", 7), started("rda-100-1-00000001", 8)].join("\n"), started("rdb-100-1-00000000", 7)];
const NONE = [started("rda-100-1-00000000", 7), started("rdb-100-1-00000000", 8)];

/** The fixtures with no join: one log of one dispatcher, an empty log, and records with no job id. */
const NO_JOIN: readonly (readonly string[])[] = [
  [[started("rda-100-1-00000000", 7), started("rda-100-1-00000001", 8)].join("\n")],
  ["", "\n"],
  [started("rda-100-1-00000000", 7).replace(',"jobId":7', ""), started("rdb-100-1-00000000", 8).replace(',"jobId":8', "")],
];

describe("doubleStartsOfLogs", () => {
  it("gives the count 1 for one job id in the logs of the two dispatchers, and 0 for none", () => {
    expect(doubleStartsOfLogs(ONE).starts.count).toBe(1);
    expect(doubleStartsOfLogs(NONE).starts.count).toBe(0);
  });

  it("tells a join for the logs of two dispatchers, and no join for one log, an empty log or records with no job id", () => {
    expect(doubleStartsOfLogs(ONE).joined).toBe(true);
    expect(doubleStartsOfLogs(NONE).joined).toBe(true);
    for (const logs of NO_JOIN) expect(doubleStartsOfLogs(logs), JSON.stringify(logs).slice(0, 60)).toMatchObject({ joined: false, starts: { count: 0 } });
    expect(doubleStartsOfLogs(NO_JOIN[2] as readonly string[]).starts).toMatchObject({ dispatchers: [], jobs: 0 });
  });

  it("counts a log that the input has two times one time, and tells the copies", () => {
    expect(doubleStartsOfLogs([...ONE, ...ONE])).toMatchObject({ starts: { count: 1, jobs: 2 }, repeated: 3, bad: 0 });
  });
});

describe("the procedure measures.doubleStarts", () => {
  it("gives the count in one typed call", async () => {
    const call = callerOf(measuresModule());
    const one = await call<LogDoubleStarts>([...DOUBLE_STARTS_PATH], { logs: ONE });
    expect(one).toEqual(doubleStartsOfLogs(ONE));
    expect(one.starts).toMatchObject({ format: DOUBLE_STARTS_FORMAT, count: 1, doubles: [{ jobId: 7 }] });
    expect((await call<LogDoubleStarts>([...DOUBLE_STARTS_PATH], { logs: NONE })).starts.count).toBe(0);
  });

  it("gives no join in the typed call for one log, an empty log or records with no job id", async () => {
    const call = callerOf(measuresModule());
    expect((await call<LogDoubleStarts>([...DOUBLE_STARTS_PATH], { logs: ONE })).joined).toBe(true);
    for (const logs of NO_JOIN) expect(await call<LogDoubleStarts>([...DOUBLE_STARTS_PATH], { logs })).toMatchObject({ joined: false, starts: { count: 0 } });
  });

  it("declares that it reads and writes nothing", () => {
    const procedure = doubleStartsProcedure();
    expect(procedure.path).toEqual(["measures", "doubleStarts"]);
    expect(procedure.metadata?.effects).toEqual({ reads: [], writes: [], idempotent: true, destructive: false });
  });

  it("refuses an input with no log, with too many logs, or with a field", async () => {
    const call = callerOf(measuresModule());
    const inputs: unknown[] = [{}, { logs: [] }, { logs: Array.from({ length: DOUBLE_STARTS_LOGS_MAX + 1 }, () => "") }, { logs: ONE, at: 1 }, { logs: [7] }];
    for (const input of inputs) await expect(call([...DOUBLE_STARTS_PATH], input), JSON.stringify(input).slice(0, 60)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("the telemetry of the count", () => {
  it("makes one span for each call, with the key of the procedure and its status", async () => {
    const spans: InvocationSpan[] = [];
    const call = callerOf(measuresModule());
    const options = { interceptors: [tracingInterceptor({ onSpan: (span: InvocationSpan) => spans.push(span) })] };
    await call([...DOUBLE_STARTS_PATH], { logs: ONE }, options);
    await expect(call([...DOUBLE_STARTS_PATH], { logs: [] }, options)).rejects.toThrow();
    expect(spans.map((span) => [span.key, span.status])).toEqual([
      ["measures.doubleStarts", "ok"],
      ["measures.doubleStarts", "error"],
    ]);
    expect(spans[1]?.code).toBe("VALIDATION_ERROR");
  });

  it("counts the calls and the errors of the procedure", async () => {
    const metrics = metricsInterceptor();
    const call = callerOf(measuresModule());
    await call([...DOUBLE_STARTS_PATH], { logs: ONE }, { interceptors: [metrics.interceptor] });
    await expect(call([...DOUBLE_STARTS_PATH], {}, { interceptors: [metrics.interceptor] })).rejects.toThrow();
    expect(metrics.snapshot()["measures.doubleStarts"]).toMatchObject({ calls: 2, errors: 1 });
  });

  it("gives the last count to an observable gauge at each collection, and no value before the first count", () => {
    const callbacks: ((result: GaugeResult) => void)[] = [];
    const made: { name: string; unit: string }[] = [];
    const meter: GaugeMeter = {
      createObservableGauge: (name, options) => {
        made.push({ name, unit: options.unit });
        return { addCallback: (callback) => void callbacks.push(callback) };
      },
    };
    let last: DoubleStarts | null = null;
    observeDoubleStarts(meter, () => last);
    const collect = (): number[] => {
      const values: number[] = [];
      for (const callback of callbacks) callback({ observe: (value) => values.push(value) });
      return values;
    };
    expect(made).toEqual([
      { name: DOUBLE_STARTS_METRIC, unit: "{job}" },
      { name: DOUBLE_STARTS_DISPATCHERS_METRIC, unit: "{dispatcher}" },
    ]);
    expect(collect()).toEqual([]);
    last = doubleStartsOfLogs(ONE).starts;
    expect(collect()).toEqual([1, 2]);
    last = doubleStartsOfLogs(NONE).starts;
    expect(collect()).toEqual([0, 2]);
  });

  it("gives no count to the gauge for one log, an empty log or records with no job id, and gives the dispatchers that it sees", () => {
    const values = new Map<string, number[]>();
    const meter: GaugeMeter = {
      createObservableGauge: (name) => ({
        addCallback: (callback) => {
          const list: number[] = [];
          values.set(name, list);
          callback({ observe: (value) => list.push(value) });
        },
      }),
    };
    const seen: [readonly string[], number][] = [
      [NO_JOIN[0] as readonly string[], 1],
      [NO_JOIN[1] as readonly string[], 0],
      [NO_JOIN[2] as readonly string[], 0],
    ];
    for (const [logs, dispatchers] of seen) {
      values.clear();
      observeDoubleStarts(meter, () => doubleStartsOfLogs(logs).starts);
      expect(values.get(DOUBLE_STARTS_METRIC), JSON.stringify(logs).slice(0, 60)).toEqual([]);
      expect(values.get(DOUBLE_STARTS_DISPATCHERS_METRIC)).toEqual([dispatchers]);
    }
  });
});
