import { appendFileSync } from "node:fs";
import { DISPATCH_STATUS_FORMAT, type DispatchStatus } from "@mark1russell7/runner-dispatch";
import { faultPlanOf, type Fault } from "@mark1russell7/rigor-chaos";
import { startFaultProxy } from "@mark1russell7/rigor-proxy";
import { contextValue, defineContextKeys, withContext } from "@mark1russell7/otel-ts/context";
import { startNodeContext } from "@mark1russell7/otel-ts/node/context";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { exportMeterProvider } from "@mark1russell7/otel-ts/node/export";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, propagationGate, type PropagationTransport } from "@mark1russell7/rigor-testkit/propagation";
import { embeddedProcess, localDev, service, type Lifecycle } from "@mark1russell7/service";
import { Client, ClientError, defineProcedure, HttpTransport, ms, pathToMethod, type AnyProcedure, type LogLevel } from "@procedures/client";
import type { ProcedureHost } from "@procedures/peer";
import * as z from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALARMS_PATH, dispatcherModule, STATUS_PATH, type AlarmStatus, type StatusSource } from "./procedures.ts";
import { isLoopback, STATUS_BASE_PATH, STATUS_DEFAULT_HOST, statusHost } from "./status-host.ts";
import { NO_ALARMS } from "./telemetry.ts";

const s = (value: number) => ({ value, unit: "s" });

/** This constant is a status of a dispatcher with one busy runner. */
const STATUS: DispatchStatus = {
  format: DISPATCH_STATUS_FORMAT,
  at: 1_000,
  stopped: false,
  runners: [
    {
      machine: "rd-small-1",
      size: "small",
      state: "busy",
      since: 900,
      run: { repository: "octo/app", runId: 100, runAttempt: 1 },
      job: { jobId: 7, status: "in_progress" },
      trust: { trusted: true, repository: "octo/app", event: "push", actor: "octo", triggeringActor: "octo" },
    },
  ],
  queue: [],
};

/** This record is a started host: its base URL, its lifecycle and the lines of its logger. */
interface Started {
  readonly host: ProcedureHost;
  readonly url: string;
  readonly port: number;
  readonly life: Lifecycle;
  readonly lines: { readonly level: LogLevel; readonly message: string }[];
}

/** This function starts a status host on a free port of the loopback address, in a service with no other part. */
const startHost = async (source: StatusSource = { status: () => STATUS }): Promise<Started> => {
  const lines: { level: LogLevel; message: string }[] = [];
  const host = statusHost({ module: dispatcherModule(source, { alarms: () => NO_ALARMS }), port: 0, logger: { log: (level, message) => void lines.push({ level, message }) } });
  const builder = service("status-test")
    .readiness({ type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 })
    .liveness({ type: "window", failAfter: s(45) })
    .startup(s(10))
    .profile(localDev);
  const life = await host.declare(builder).run({ process: embeddedProcess() });
  const address = host.info.endpoints().find((endpoint) => endpoint.type === "http")?.address;
  if (address === undefined) throw new Error("The host has no HTTP endpoint.");
  return { host, url: address, port: Number(new URL(address).port), life, lines };
};

/** This function stops a started host, and gives its exit code. */
const stop = async (started: Started): Promise<number> => {
  await started.life.shutdown("The test ended.");
  return started.life.done;
};

/** This function calls a procedure of a host at a base URL, with a time limit. */
const callAt = <T>(url: string, path: readonly string[], input: unknown = {}, limitMs = 2_000): Promise<T> => {
  const client = new Client({ transport: new HttpTransport({ baseUrl: url, timeout: ms(limitMs) }) });
  return client.call<unknown, T>(pathToMethod([...path]), input);
};

describe("the status host", () => {
  let started: Started;
  beforeAll(async () => {
    started = await startHost();
  });
  afterAll(async () => {
    expect(await stop(started)).toBe(0);
  });

  it("listens on the loopback address, under the base path /api", () => {
    expect(STATUS_DEFAULT_HOST).toBe("127.0.0.1");
    expect(new URL(started.url).hostname).toBe("127.0.0.1");
    expect(new URL(started.url).pathname).toBe(STATUS_BASE_PATH);
  });

  it("gives the record dispatch-status/1 to a call of dispatcher.status over HTTP", async () => {
    expect(await callAt<DispatchStatus>(started.url, STATUS_PATH)).toEqual(STATUS);
  });

  it("gives each alarm to a call of dispatcher.alarms over HTTP", async () => {
    const alarms = await callAt<AlarmStatus[]>(started.url, ALARMS_PATH);
    expect(alarms.map((alarm) => [alarm.kind, alarm.on])).toEqual([
      ["machines.unregistered", false],
      ["jobs.starved", false],
    ]);
  });

  it("refuses a call of a procedure of the registry that is not a procedure of the dispatcher", async () => {
    const paths = started.host.registry
      .getAll()
      .map((procedure) => procedure.path)
      .filter((path) => path[0] !== "dispatcher");
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths.slice(0, 5)) {
      await expect(callAt(started.url, path)).rejects.toBeInstanceOf(ClientError);
    }
  });

  it("refuses an input with a field, and the call gives an error, not a status", async () => {
    await expect(callAt(started.url, STATUS_PATH, { machine: "rd-small-1" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("the rules of the status host", () => {
  it("refuses a module with a procedure that writes", () => {
    const writer = defineProcedure({
      path: ["dispatcher", "stop"],
      input: z.object({}),
      output: z.object({}),
      metadata: { effects: { reads: [], writes: ["runner-dispatch"], idempotent: true, destructive: false } },
      handler: () => ({}),
    }) as AnyProcedure;
    expect(() => statusHost({ module: { name: "dispatcher", procedures: [writer] }, port: 0 })).toThrow(RangeError);
  });

  it("trusts the baggage of a caller on the loopback address only", () => {
    expect(["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"].map(isLoopback)).toEqual([true, true, true, true]);
    expect(["10.0.0.5", "192.168.1.2", "::ffff:10.0.0.5", "fe80::1", undefined].map(isLoopback)).toEqual([false, false, false, false, false]);
  });

  it("closes its listener at the stop of the service", async () => {
    const started = await startHost();
    expect(await callAt<DispatchStatus>(started.url, STATUS_PATH)).toEqual(STATUS);
    expect(await stop(started)).toBe(0);
    await expect(callAt(started.url, STATUS_PATH, {}, 1_000)).rejects.toThrow();
  });
});

describe("faults between a reader and the status host", () => {
  it("gives the reader an error at a reset and at a stall, and the daemon keeps its service", async () => {
    const started = await startHost();
    try {
      // Connection 0 gets a reset before the request. Connection 1 gets a stall of its answer, longer than the time limit of the reader.
      const faults: Fault[] = [
        { connection: 0, direction: "up", at: { frame: 0 }, kind: "reset" },
        { connection: 1, direction: "down", at: { frame: 0 }, kind: "stall", ms: 3_000 },
      ];
      const proxy = await startFaultProxy({ target: { host: "127.0.0.1", port: started.port }, plan: faultPlanOf(faults), protocol: "http" });
      try {
        const through = `http://127.0.0.1:${proxy.port}${STATUS_BASE_PATH}`;
        await expect(callAt(through, STATUS_PATH, {}, 1_000)).rejects.toBeInstanceOf(ClientError);
        await expect(callAt(through, STATUS_PATH, {}, 500)).rejects.toMatchObject({ code: "TIMEOUT" });
        expect(proxy.records.map((record) => record.kind)).toEqual(["reset", "stall"]);
      } finally {
        await proxy.close();
      }
      expect(started.life.state).not.toBe("exited");
      expect(await callAt<DispatchStatus>(started.url, STATUS_PATH)).toEqual(STATUS);
    } finally {
      expect(await stop(started)).toBe(0);
    }
  });
});

describe("the propagation gate on the HTTP face of the status host", () => {
  const KEY = "request.id";
  const capture = captureTelemetry({ sdk: "external" });
  // The meter provider is the one of the daemon: `exportMeterProvider` of otel-ts, with its views that remove a key of high cardinality.
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
  const meterFactory = exportMeterProvider({ env: {}, exporter: metricExporter });
  let meterProvider: ReturnType<NonNullable<typeof meterFactory>> | undefined;
  const records = {
    spans: () => capture.spans(),
    logRecords: () => capture.logRecords(),
    metricPoints: async () => {
      await meterProvider?.forceFlush();
      return metricExporter
        .getMetrics()
        .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => ({ name: metric.descriptor.name, attributes: point.attributes })))));
    },
    reset: async () => {
      await meterProvider?.forceFlush();
      metricExporter.reset();
      await capture.reset();
    },
  };
  let telemetry: ReturnType<typeof startNodeContext> | undefined;
  let started: Started | undefined;
  /** This field is the handler of the gate for the call in progress. The status source starts it one time. */
  let handler: (() => Promise<void>) | undefined;
  let reached: Promise<void> = Promise.resolve();

  beforeAll(async () => {
    defineContextKeys({ [KEY]: { cardinality: "high", propagate: "internal" } });
    // The test owns the one context of the process, as the service owns it in the daemon. The service of the host then leaves it.
    telemetry = startNodeContext({
      serviceName: "status-test",
      env: {},
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => {
        if (meterFactory === undefined) throw new Error("The meter provider of otel-ts did not take the exporter.");
        meterProvider = meterFactory(resource);
        return meterProvider;
      },
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
    });
    started = await startHost({
      status: () => {
        const run = handler;
        handler = undefined;
        reached = run?.() ?? Promise.resolve();
        return STATUS;
      },
    });
  });
  afterAll(async () => {
    if (started !== undefined) expect(await stop(started)).toBe(0);
    await telemetry?.shutdown();
  });

  it("takes the trace and the context id from the reader to the procedure, and into its span, log record and metric", async () => {
    const url = started?.url ?? "";
    const http: PropagationTransport = {
      name: "http dispatcher.status",
      call: async (run) => {
        handler = run;
        try {
          expect(await callAt<DispatchStatus>(url, STATUS_PATH)).toEqual(STATUS);
          if (handler !== undefined) throw new Error("The call did not reach the status source.");
          await reached;
        } finally {
          handler = undefined;
        }
      },
    };
    const report = await propagationGate({
      key: KEY,
      transports: [http],
      capture: records,
      withValue: (key, value, fn) => withContext({ [key]: value }, fn),
      readValue: (key) => contextValue(key),
    });
    const text = formatPropagationReport(report);
    if (process.env["GITHUB_STEP_SUMMARY"]) appendFileSync(process.env["GITHUB_STEP_SUMMARY"], `${text}\n\n`);
    expect(report.lines.map((line) => [line.transport, line.verdict, line.faults])).toEqual([["http dispatcher.status", "pass", []]]);
    // The host makes a span of the server for each call, in the trace of the reader.
    const server = (await capture.spans()).filter((span) => span.name.includes("dispatcher.status"));
    expect(server.length).toBeGreaterThan(0);
  });
});
