/**
 * The spans, the metrics and the log records of the passes of a program, on a captured OpenTelemetry SDK.
 * The program is on a fake GitHub and a fake Proxmox VE. The exchanges with Proxmox VE go through the wire of the tests.
 */
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { fakeClock, fakeProcess } from "@mark1russell7/service/testing";
import { context, SpanKind, SpanStatusCode, type Attributes } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restGitHubApi } from "./cli.ts";
import { doc, GITHUB_TOKEN, NO_APPS, PROXMOX_TOKEN, REPO, SECRETS, settle, wireOf } from "./fixtures.ts";
import { HTTP_DURATION_METRIC, tracedExchange } from "./http-span.ts";
import { round } from "./index.ts";
import { emitLogLine } from "./log-line.ts";
import { parseProgram, prepareProgram, type LogLine } from "./program.ts";
import { ATTRIBUTES, CAPACITY_METRIC, METER_NAME, PASS_METRICS, PASS_SPAN } from "./telemetry.ts";

// Each test has its own SDK, because the callback of a gauge stays on its meter provider.
const start = () => captureTelemetry();
let capture: ReturnType<typeof start>;
const manager = new AsyncLocalStorageContextManager();
let unregister = (): void => {};
beforeEach(() => {
  context.setGlobalContextManager(manager.enable());
  capture = start();
  unregister = capture.register();
});
afterEach(async () => {
  unregister();
  manager.disable();
  context.disable();
  await capture.shutdown();
});

/** This record is one point of a metric: a count, or the count and the sum of a histogram. */
interface MetricPoint {
  readonly attributes: Attributes;
  readonly value: unknown;
}

/** This function reads each metric one time and gives its points by name. A second read gives only the new counts. */
const metricValues = async (): Promise<ReadonlyMap<string, readonly MetricPoint[]>> => {
  const { resourceMetrics } = await capture.metricReader.collect();
  return new Map(resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.map((metric) => [metric.descriptor.name, metric.dataPoints as readonly MetricPoint[]] as const)));
};

/** This function gives the count of a counter or of a gauge with an attribute. */
const countOf = (points: readonly MetricPoint[] | undefined, key?: string, value?: string): unknown =>
  points?.find((point) => key === undefined || point.attributes[key] === value)?.value;

const FIRST = { settings: { format: "dispatch-settings/1", prefix: "rd", capacity: 1, sizes: ["small"], standard: "small", firstFile: "/etc/runner-dispatch/first" } };

/** This function prepares a program with two queued runs, 100 and 101. With `leftover`, run 99 has a merged request and run 102 has an open one. */
const stage = async (over: Record<string, unknown> = {}, first: () => Promise<string | null> = () => Promise.resolve(null), broken = false, leftover = false) => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], address: () => null });
  for (const runId of [100, 101]) {
    world.addRun({ repository: REPO, runId, runAttempt: 1, event: "push", headRepository: REPO, headBranch: `b${String(runId)}`, actor: "octo", triggeringActor: "octo" }, [
      { labels: [`run-${String(runId)}-1`], duration: 4000 },
    ]);
  }
  for (const runId of leftover ? [99, 102] : []) {
    world.addRun({ repository: REPO, runId, runAttempt: 1, event: "pull_request", headRepository: REPO, headBranch: `b${String(runId)}`, actor: "octo", triggeringActor: "octo" }, [
      { labels: [`run-${String(runId)}-1`], duration: 4000 },
    ]);
  }
  if (leftover) world.closeRequest(REPO, "b99");
  const read = parseProgram(doc(over));
  if (!read.ok) throw new Error(read.problems.join(" "));
  const lines: LogLine[] = [];
  const prepared = await prepareProgram(read.value, SECRETS, {
    github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
    proxmox: () => (broken ? () => Promise.reject(new TypeError(`The host refused ${PROXMOX_TOKEN}.`)) : wireOf(pve.api)),
    folders: () => {
      throw new Error("The test has no folders.");
    },
    exists: () => Promise.resolve(false),
    firstList: first,
    slotGrant: () => Promise.reject(new Error("The test reads no grant.")),
    ...NO_APPS,
    log: (line) => lines.push(line),
    clock,
    suffix: countingSuffix(),
    random: () => 0,
  });
  if (!prepared.ok) throw new Error(prepared.problems.join(" "));
  const { builder, parts } = prepared.value;
  /** This function does some passes, with 5 seconds between two of them. */
  const passes = (count: number) =>
    round(
      {
        ...parts,
        passes: count,
        wait: async (ms) => {
          await clock.advance(ms);
          pve.tick(ms / 1000);
        },
        sleep: 5,
      },
      new AbortController().signal,
    );
  /** This function runs the service for a time in seconds, and then it stops the service. */
  const serve = async (seconds: number): Promise<void> => {
    const advance = async (ms: number, step: number): Promise<void> => {
      for (let moved = 0; moved < ms; moved += step) {
        await clock.advance(step);
        pve.tick(step / 1000);
        await settle();
      }
    };
    const run = builder.run({ clock, process: fakeProcess({ clock }) });
    await advance(seconds * 1000, 100);
    const exit = (await run).shutdown("The test ended.");
    await advance(20_000, 100);
    await exit;
  };
  return { lines, passes, serve };
};

const spansOf = async (name: string): Promise<readonly ReadableSpan[]> => (await capture.spans()).filter((span) => span.name === name);

describe("the span of a pass", () => {
  it("is the root of a trace, has the counts of the report, and has the span of each request of the pass", async () => {
    const at = await stage();
    await at.passes(2);
    const passes = await spansOf(PASS_SPAN);
    expect(passes).toHaveLength(2);
    const [first, second] = passes;
    expect(first?.parentSpanContext).toBeUndefined();
    expect(second?.spanContext().traceId).not.toBe(first?.spanContext().traceId);
    expect(first?.status.code).toBe(SpanStatusCode.UNSET);
    expect(first?.attributes).toMatchObject({
      "runner_dispatch.prefix": "rd",
      [ATTRIBUTES.outcome]: "ok",
      "runner_dispatch.pass.made": 2,
      "runner_dispatch.pass.machines": 2,
      "runner_dispatch.pass.failures": 0,
    });
    const under = (await capture.spans()).filter((span) => span.parentSpanContext?.spanId === first?.spanContext().spanId).map((span) => span.name);
    expect(under.toSorted()).toEqual([
      "runner_dispatch.machines",
      "runner_dispatch.make",
      "runner_dispatch.make",
      "runner_dispatch.register",
      "runner_dispatch.register",
      "runner_dispatch.spares",
      "runner_dispatch.views",
    ]);
  });

  it("has the status ERROR in the service when a request fails, and the error record of the loop has the same trace", async () => {
    const at = await stage({}, undefined, true);
    await at.serve(3);
    const [pass] = await spansOf(PASS_SPAN);
    expect(pass?.status.code).toBe(SpanStatusCode.ERROR);
    expect(pass?.attributes).toMatchObject({ [ATTRIBUTES.outcome]: "failed", "error.type": "failed" });
    const records = await capture.logRecords();
    for (const event of ["runner_dispatch.pass", "runner_dispatch.pass_failed"]) {
      const record = records.find((each) => each.eventName === event);
      expect(record?.spanContext?.traceId, event).toBe(pass?.spanContext().traceId);
    }
    expect(records.find((each) => each.eventName === "runner_dispatch.pass_failed")).toMatchObject({ severityText: "ERROR", attributes: { "runner_dispatch.pass.failed_in_row": 1 } });
    expect(at.lines.some((line) => line.event === "pass-failed")).toBe(true);
  });
});

describe("the metrics of the passes", () => {
  it("counts each run of the first list one time, at its entry, and the machines that it got", async () => {
    let text: string | null = null;
    const at = await stage(FIRST, () => Promise.resolve(text));
    await at.passes(1);
    const none = await metricValues();
    expect(countOf(none.get(PASS_METRICS.firstRuns))).toBe(0);
    expect(countOf(none.get(PASS_METRICS.firstBadLines))).toBe(0);
    // The capacity is one machine, and run 100 has it. Run 101 enters the list and stays in the reports of the next passes.
    text = `${REPO} branch:b101\nbad`;
    await at.passes(2);
    const some = await metricValues();
    expect(countOf(some.get(PASS_METRICS.firstRuns))).toBe(1);
    expect(countOf(some.get(PASS_METRICS.firstBadLines))).toBe(1);
    const reports = (await spansOf(PASS_SPAN)).map((span) => span.attributes["runner_dispatch.pass.first.runs"]);
    expect(reports).toEqual([0, 1, 1]);
  });

  it("counts the machine of a run of the first list", async () => {
    const at = await stage(FIRST, () => Promise.resolve(`${REPO} branch:b101`));
    await at.passes(1);
    const values = await metricValues();
    expect(countOf(values.get(PASS_METRICS.firstRuns))).toBe(1);
    expect(countOf(values.get(PASS_METRICS.firstMachines))).toBe(1);
  });

  it("has no metric of the first list without the setting", async () => {
    const at = await stage();
    await at.passes(1);
    const values = await metricValues();
    for (const name of [PASS_METRICS.firstRuns, PASS_METRICS.firstMachines, PASS_METRICS.firstBadLines]) expect(values.get(name) ?? [], name).toEqual([]);
  });

  it("counts a first list that it cannot read as a failed request with its own name", async () => {
    const at = await stage(FIRST, () => Promise.reject(new Error("no disk")));
    await at.passes(1);
    const values = await metricValues();
    expect(countOf(values.get(PASS_METRICS.failures), ATTRIBUTES.request, "first-list")).toBe(1);
    expect(countOf(values.get(PASS_METRICS.duration), ATTRIBUTES.outcome, "ok")).toMatchObject({ count: 1 });
  });

  it("gives the time of each pass, the machines by state and the waiting jobs by reason", async () => {
    const at = await stage({ settings: { ...FIRST.settings, firstFile: undefined } });
    await at.passes(1);
    const values = await metricValues();
    expect(countOf(values.get(PASS_METRICS.duration), ATTRIBUTES.outcome, "ok")).toMatchObject({ count: 1 });
    expect(countOf(values.get(PASS_METRICS.made), ATTRIBUTES.size, "small")).toBe(1);
    const machines = values.get(PASS_METRICS.machines) ?? [];
    expect(machines.reduce((sum, point) => sum + Number(point.value), 0)).toBe(1);
    expect(countOf(values.get(PASS_METRICS.waiting), ATTRIBUTES.reason, "capacity")).toBe(1);
    expect(countOf(values.get(PASS_METRICS.waiting), ATTRIBUTES.reason, "trust")).toBe(0);
    expect((values.get(CAPACITY_METRIC) ?? []).map((point) => point.value)).toEqual([FIRST.settings.capacity]);
  });

  it("gives the longest time of the phases of a machine that ended", async () => {
    const at = await stage();
    await at.serve(100);
    const phases = (await metricValues()).get(PASS_METRICS.machinePhase) ?? [];
    const ended = at.lines.filter((line) => line.event === "machine-measure");
    expect(ended.length).toBeGreaterThan(0);
    expect(phases.length).toBeGreaterThan(0);
    for (const point of phases) expect(Object.keys(point.attributes).toSorted()).toEqual([ATTRIBUTES.size, ATTRIBUTES.phase].toSorted());
  });
});

describe("the runs of a closed pull request", () => {
  it("are in the gauge by reason, in the span and in the log record of the pass, with the id of each run", async () => {
    const at = await stage({ rules: { format: "trust-rules/1", repositories: [REPO], events: ["push", "pull_request"], actors: ["octo"] }, settings: { ...FIRST.settings, firstFile: undefined } }, undefined, false, true);
    await at.passes(1);
    const waiting = (await metricValues()).get(PASS_METRICS.waiting);
    expect(countOf(waiting, ATTRIBUTES.reason, "leftover")).toBe(1);
    expect(countOf(waiting, ATTRIBUTES.reason, "capacity")).toBe(2);
    const [pass] = await spansOf(PASS_SPAN);
    expect(pass?.attributes).toMatchObject({ "runner_dispatch.pass.waiting": 3, "runner_dispatch.pass.leftover": 1 });
    const record = (await capture.logRecords()).find((each) => each.eventName === "runner_dispatch.pass");
    expect(record?.attributes).toMatchObject({ "runner_dispatch.pass.leftover": 1, "runner_dispatch.pass.leftover.runs": ["99"] });
  });

  it("have the value 0 in the gauge when no run is held back", async () => {
    const at = await stage();
    await at.passes(1);
    expect(countOf((await metricValues()).get(PASS_METRICS.waiting), ATTRIBUTES.reason, "leftover")).toBe(0);
  });
});

describe("the log records of the lines", () => {
  it("gives one record for each line of a pass, with the trace of its pass", async () => {
    const at = await stage();
    await at.passes(1);
    const [pass] = await spansOf(PASS_SPAN);
    const records = (await capture.logRecords()).filter((record) => record.instrumentationScope.name === METER_NAME);
    expect(records.map((record) => [record.eventName, record.severityText])).toEqual([["runner_dispatch.pass", "INFO"]]);
    expect(records[0]?.spanContext?.spanId).toBe(pass?.spanContext().spanId);
    expect(records[0]?.attributes).toMatchObject({ "runner_dispatch.prefix": "rd", "runner_dispatch.pass.made": 2 });
    expect(at.lines.map((line) => line.event)).toEqual(["declaration", "pass"]);
  });

  it("removes each secret from the text and the attributes, and gives no record for an alarm", async () => {
    emitLogLine({ event: "problem", text: `The server said ${GITHUB_TOKEN}.` }, "rd", [GITHUB_TOKEN]);
    emitLogLine({ event: "alarm", alarm: { kind: "jobs.starved", on: true, value: 1, threshold: 1, at: 0, text: "An alarm." } }, "rd", []);
    const records = await capture.logRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ eventName: "runner_dispatch.problem", severityText: "WARN" });
    expect(JSON.stringify([records[0]?.body, records[0]?.attributes])).not.toContain(GITHUB_TOKEN);
  });

  it("puts no secret into a span or a record when the client of Proxmox VE fails with a token in its error", async () => {
    const at = await stage({}, undefined, true);
    await at.passes(1);
    const spans = await capture.spans();
    const records = await capture.logRecords();
    expect(spans.length).toBeGreaterThan(0);
    expect(records.length).toBeGreaterThan(0);
    const seen = JSON.stringify([spans.map((span) => [span.attributes, span.status, span.events]), records.map((record) => [record.body, record.attributes])]);
    expect(seen).not.toContain("0123-secret-of-proxmox");
  });
});

describe("the span of an HTTP exchange", () => {
  it("is a CLIENT span with the HTTP names, and its time is in the histogram", async () => {
    const reply = await tracedExchange({ method: "GET", url: "https://pve.example:8006/api2/json/version" }, () => Promise.resolve({ status: 200, body: "x" }));
    expect(reply).toEqual({ status: 200, body: "x" });
    const [span] = await capture.spans();
    expect(span?.kind).toBe(SpanKind.CLIENT);
    expect(span?.attributes).toMatchObject({ "http.request.method": "GET", "server.address": "pve.example", "server.port": 8006, "http.response.status_code": 200 });
    const [point] = (await metricValues()).get(HTTP_DURATION_METRIC) ?? [];
    expect(point?.attributes).toEqual({ "http.request.method": "GET", "server.address": "pve.example", "server.port": 8006, "http.response.status_code": 200 });
    expect(point?.value).toMatchObject({ count: 1 });
  });

  it("gives a status from 400 as a reply, and as an error of the span and of the histogram", async () => {
    await expect(tracedExchange({ method: "GET", url: "https://api.example/x" }, () => Promise.resolve({ status: 503 }))).resolves.toEqual({ status: 503 });
    const [span] = await capture.spans();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect((await metricValues()).get(HTTP_DURATION_METRIC)?.[0]?.attributes).toMatchObject({ "error.type": "503", "server.port": 443 });
  });

  it("lets an error of the exchange go on, and records its class", async () => {
    const error = new TypeError("no route");
    await expect(tracedExchange({ method: "POST", url: "http://pve.example/x" }, () => Promise.reject(error))).rejects.toBe(error);
    expect((await capture.spans())[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect((await metricValues()).get(HTTP_DURATION_METRIC)?.[0]?.attributes).toMatchObject({ "error.type": "TypeError", "server.port": 80 });
  });

  it("covers each request of the GitHub client, sends no trace header and records no token", async () => {
    const sent: Readonly<Record<string, string>>[] = [];
    const api = restGitHubApi({
      token: GITHUB_TOKEN,
      transport: (exchange) => {
        sent.push({ ...exchange.headers });
        return Promise.resolve({ status: 200, headers: {}, body: {} });
      },
    });
    await api.request({ method: "GET", path: "/repos/octo/app/actions/runs", query: { status: "queued" }, body: null }, new AbortController().signal);
    const spans = await capture.spans();
    expect(spans.filter((span) => span.attributes["server.address"] === "api.github.com" && span.kind === SpanKind.CLIENT)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0] ?? {}).map((name) => name.toLowerCase())).not.toContain("traceparent");
    expect(JSON.stringify(spans.map((span) => [span.attributes, span.events]))).not.toContain(GITHUB_TOKEN);
  });
});
