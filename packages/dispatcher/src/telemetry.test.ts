import { createDispatcher, type AlarmNote } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { fakeClock } from "@mark1russell7/service/testing";
import type { Attributes, ObservableCallback, ObservableGauge } from "@opentelemetry/api";
import { callerOf, metricsInterceptor, tracingInterceptor, type InvocationSpan } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { doc, REPO, SECRETS, wireOf } from "./fixtures.ts";
import { ALARMS_PATH, dispatcherModule, type AlarmStatus } from "./procedures.ts";
import { parseProgram, prepareProgram, type LogLine } from "./program.ts";
import { ALARM_METRICS, ALARM_QUERIES, ATTRIBUTES, dispatchMetrics, MACHINE_ADDRESS_METRIC, MACHINE_ENDS_METRIC, type DispatchMeter } from "./telemetry.ts";

/** This record is one value of a counter or of a histogram. */
interface Point {
  readonly name: string;
  readonly value: number;
  readonly attributes: Attributes | undefined;
}

/** This function makes a meter that keeps each value. The method `gauges` does one collection. */
const memoryMeter = () => {
  const points: Point[] = [];
  const callbacks = new Map<string, ObservableCallback>();
  const units = new Map<string, string | undefined>();
  const keep = (name: string, unit: string | undefined) => {
    units.set(name, unit);
    return (value: number, attributes?: Attributes): void => void points.push({ name, value, attributes });
  };
  const meter: DispatchMeter = {
    createCounter: (name, options) => ({ add: keep(name, options?.unit) }),
    createHistogram: (name, options) => ({ record: keep(name, options?.unit) }),
    createObservableGauge: (name, options) => {
      units.set(name, options?.unit);
      return { addCallback: (callback: ObservableCallback) => void callbacks.set(name, callback), removeCallback: () => {} } as ObservableGauge;
    },
  };
  const gauges = (): Record<string, number> => {
    const values: Record<string, number> = {};
    for (const [name, callback] of callbacks) void callback({ observe: (value) => void (values[name] = value) });
    return values;
  };
  return { meter, points, units, gauges };
};

/** This function runs a program on a fake Proxmox VE whose machines get the address of a test. The fake starts no runner. */
const programWith = async (address: string | null) => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], address: () => address });
  const lines: LogLine[] = [];
  const memory = memoryMeter();
  const read = parseProgram(doc());
  if (!read.ok) throw new Error(read.problems.join(" "));
  const prepared = await prepareProgram(read.value, SECRETS, {
    github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
    proxmox: () => wireOf(pve.api),
    folders: () => {
      throw new Error("The test has no folders.");
    },
    exists: () => Promise.resolve(false),
    firstList: () => Promise.resolve(null),
    log: (line) => lines.push(line),
    meter: memory.meter,
    clock,
  });
  if (!prepared.ok) throw new Error(prepared.problems.join(" "));
  const { parts } = prepared.value;
  const dispatcher = createDispatcher<AbortSignal>({ ...parts, now: () => clock.now(), suffix: countingSuffix() });
  world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [
    { labels: ["run-100-1"], duration: 4000 },
  ]);
  const signal = new AbortController().signal;
  /** This function does one pass each 5 seconds. One tick of the fake Proxmox VE is one second. */
  const run = async (seconds: number): Promise<void> => {
    for (let at = 0; at < seconds; at += 5) {
      parts.onReport(await dispatcher.pass(signal));
      await clock.advance(5000);
      pve.tick(5);
    }
  };
  const alarms = () => lines.flatMap((line) => (line.event === "alarm" ? [line.alarm] : []));
  return { run, alarms, lines, memory, dispatcher, prepared: prepared.value };
};

describe("a program whose machines get no address", () => {
  it("counts each end as timer.register with no address, and gives one alarm at the third end", async () => {
    const at = await programWith(null);
    await at.run(120);
    expect(at.alarms()).toEqual([]);
    expect(at.memory.gauges()[ALARM_METRICS["machines.unregistered"]]).toBeLessThan(3);
    await at.run(240);
    const ends = at.memory.points.filter((point) => point.name === MACHINE_ENDS_METRIC);
    expect(ends.length).toBeGreaterThanOrEqual(3);
    for (const end of ends) {
      expect(end).toEqual({
        name: MACHINE_ENDS_METRIC,
        value: 1,
        attributes: { [ATTRIBUTES.end]: "timer.register", [ATTRIBUTES.size]: "small", [ATTRIBUTES.address]: "absent" },
      });
    }
    expect(at.memory.points.filter((point) => point.name === MACHINE_ADDRESS_METRIC)).toEqual([]);
    expect(at.alarms()).toMatchObject([{ kind: "machines.unregistered", on: true, value: 3, threshold: 3 }]);
    expect(at.memory.gauges()[ALARM_METRICS["machines.unregistered"]]).toBe(ends.length);
  });
});

describe("a program whose machines get an address", () => {
  it("records the time to the first address one time for each machine, and the end tells that the address was there", async () => {
    const at = await programWith("192.0.2.7");
    await at.run(100);
    const ends = at.memory.points.filter((point) => point.name === MACHINE_ENDS_METRIC);
    const times = at.memory.points.filter((point) => point.name === MACHINE_ADDRESS_METRIC);
    expect(ends[0]?.attributes).toMatchObject({ [ATTRIBUTES.end]: "timer.register", [ATTRIBUTES.address]: "present" });
    expect(times.length).toBeGreaterThanOrEqual(1);
    expect(times.length).toBeLessThanOrEqual(ends.length + 1);
    for (const time of times) {
      expect(time.attributes).toEqual({ [ATTRIBUTES.size]: "small" });
      expect(time.value).toBeGreaterThan(0);
      expect(time.value).toBeLessThan(30);
    }
  });
});

describe("dispatchMetrics", () => {
  const note = (unregistered: number, starved: number): AlarmNote => ({
    state: { unregistered, starvedFrom: null, on: [] },
    values: { "machines.unregistered": unregistered, "jobs.starved": starved },
    changes: [],
  });

  it("gives the kind of each end, and the last values to the gauges", () => {
    const memory = memoryMeter();
    const recorder = dispatchMetrics(memory.meter);
    expect(memory.gauges()).toEqual({ [ALARM_METRICS["machines.unregistered"]]: 0, [ALARM_METRICS["jobs.starved"]]: 0 });
    const ends = (["job.completed", "timer.register", "provider.failed"] as const).map((end) => ({ machine: "rd-1", size: null, end, addressed: null }));
    recorder.record({ ends, addresses: [] }, note(2, 60));
    expect(memory.points.map((point) => point.attributes?.[ATTRIBUTES.end])).toEqual(["job.completed", "timer.register", "provider.failed"]);
    expect(memory.points.map((point) => point.attributes?.[ATTRIBUTES.address])).toEqual(["unknown", "unknown", "unknown"]);
    expect(memory.gauges()).toEqual({ [ALARM_METRICS["machines.unregistered"]]: 2, [ALARM_METRICS["jobs.starved"]]: 60 });
    expect(Object.fromEntries(memory.units)).toEqual({
      [MACHINE_ENDS_METRIC]: "{machine}",
      [MACHINE_ADDRESS_METRIC]: "s",
      [ALARM_METRICS["machines.unregistered"]]: "{machine}",
      [ALARM_METRICS["jobs.starved"]]: "s",
    });
  });

  it("uses the meter of the process when there is no other meter, and does nothing without an OpenTelemetry SDK", () => {
    expect(() => dispatchMetrics().record({ ends: [{ machine: "a", size: "small", end: "job.completed", addressed: true }], addresses: [] }, note(0, 0))).not.toThrow();
  });

  it("has a saved query with the threshold of each alarm", () => {
    expect(ALARM_QUERIES).toEqual([
      { kind: "machines.unregistered", query: "max(runner_dispatch_machine_unregistered) >= 3" },
      { kind: "jobs.starved", query: "max(runner_dispatch_job_starved) >= 3600" },
    ]);
  });
});

describe("the procedure dispatcher.alarms", () => {
  it("gives the state of each alarm of a program in one typed call, with one span and one count", async () => {
    const at = await programWith(null);
    await at.run(360);
    const call = callerOf(dispatcherModule(at.dispatcher, at.prepared));
    const spans: InvocationSpan[] = [];
    const metrics = metricsInterceptor();
    const interceptors = [tracingInterceptor({ onSpan: (span: InvocationSpan) => spans.push(span) }), metrics.interceptor];
    const alarms = await call<readonly AlarmStatus[]>([...ALARMS_PATH], {}, { interceptors });
    expect(alarms).toMatchObject([
      { kind: "machines.unregistered", on: true, threshold: 3 },
      { kind: "jobs.starved", on: false, threshold: 3600 },
    ]);
    expect(spans.map((span) => [span.key, span.status])).toEqual([["dispatcher.alarms", "ok"]]);
    expect(metrics.snapshot()["dispatcher.alarms"]).toMatchObject({ calls: 1, errors: 0 });
    await expect(call([...ALARMS_PATH], { at: 1 })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("is not in the module without a source of the alarms", async () => {
    const at = await programWith(null);
    expect(dispatcherModule(at.dispatcher).procedures.map((each) => each.path.join("."))).toEqual(["dispatcher.status"]);
  });
});
