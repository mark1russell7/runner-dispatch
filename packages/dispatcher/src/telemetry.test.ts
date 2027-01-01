import { createDispatcher, type AlarmNote, type PassReport } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { startScriptedServer, type ScriptedReply } from "@mark1russell7/rigor-testkit/http";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { fakeClock } from "@mark1russell7/service/testing";
import type { Attributes, ObservableCallback, ObservableGauge } from "@opentelemetry/api";
import { callerOf, metricsInterceptor, tracingInterceptor, type InvocationSpan } from "@procedures/client";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { doc, GITHUB_TOKEN, NO_APPS, REPO, SECRETS, wireOf } from "./fixtures.ts";
import { ALARMS_PATH, dispatcherModule, type AlarmStatus } from "./procedures.ts";
import { parseProgram, prepareProgram, readSecrets, SECRET_VARIABLES, telemetryEnvironment, type LogLine, type Secrets } from "./program.ts";
import { PUSH_RETRY_MS } from "./push.ts";
import { ALARM_EVENT_NAME, ALARM_METRICS, ALARM_QUERIES, ATTRIBUTES, dispatchMetrics, JOB_NAME_ATTRIBUTE, MACHINE_ADDRESS_METRIC, MACHINE_ENDS_METRIC, MACHINE_HOST_MEMORY_METRIC, MACHINE_MEMORY_METRIC, MACHINE_RECEIVED_METRIC, MACHINE_SENT_METRIC, MACHINE_SPARE_ATTRIBUTE, MACHINE_START_METRIC, PASS_METRICS, SPARE_METRICS, type DispatchMeter } from "./telemetry.ts";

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
const programWith = async (
  address: string | null,
  { over = {}, secrets = SECRETS, ownMeter = true, jobs = 1, sleep = 5 }: { over?: Record<string, unknown>; secrets?: Secrets; ownMeter?: boolean; jobs?: number; sleep?: number } = {},
) => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], address: () => address });
  const lines: LogLine[] = [];
  const memory = memoryMeter();
  const read = parseProgram(doc(over));
  if (!read.ok) throw new Error(read.problems.join(" "));
  const prepared = await prepareProgram(read.value, secrets, {
    github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
    proxmox: () => wireOf(pve.api),
    folders: () => {
      throw new Error("The test has no folders.");
    },
    exists: () => Promise.resolve(false),
    firstList: () => Promise.resolve(null),
    slotGrant: () => Promise.reject(new Error("The test reads no grant.")),
    ...NO_APPS,
    log: (line) => lines.push(line),
    ...(ownMeter ? { meter: memory.meter } : {}),
    clock,
  });
  if (!prepared.ok) throw new Error(prepared.problems.join(" "));
  const { parts } = prepared.value;
  const dispatcher = createDispatcher<AbortSignal>({ ...parts, now: () => clock.now(), suffix: countingSuffix() });
  for (let runId = 100; runId < 100 + jobs; runId += 1) {
    world.addRun({ repository: REPO, runId, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [
      { labels: [`run-${String(runId)}-1`], duration: 4000 },
    ]);
  }
  const signal = new AbortController().signal;
  /** This function does one pass each `sleep` seconds. One tick of the fake Proxmox VE is one second. */
  const run = async (seconds: number): Promise<void> => {
    for (let at = 0; at < seconds; at += sleep) {
      parts.onReport(await dispatcher.pass(signal));
      await prepared.value.pushes();
      await clock.advance(sleep * 1000);
      pve.tick(sleep);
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

describe("the time to the alarm with the times of a daemon", () => {
  /** This function gives the time of the alarm in seconds, with no address and a registration time of 300 s. */
  const alarmAfter = async (jobs: number, capacity: number): Promise<number> => {
    const over = {
      times: { format: "machine-times/1", make: 300, register: 300, idle: 300, job: 21_600, retry: 5, retryMax: 60, pass: 60 },
      settings: { format: "dispatch-settings/1", prefix: "rd", capacity, sizes: ["small"], standard: "small" },
      loop: { sleep: 20, bound: 30, retry: 2, retryMax: 10, close: 0.5 },
      profile: "daemon",
      drain: 35,
    };
    const at = await programWith(null, { over, jobs, sleep: 20 });
    await at.run(1800);
    const [alarm] = at.alarms();
    if (alarm?.kind !== "machines.unregistered") throw new Error("The alarm machines.unregistered did not come first.");
    return alarm.at / 1000;
  };

  it("is 15 minutes or less when two jobs wait and two machines fit", async () => {
    expect(await alarmAfter(2, 2)).toBeLessThanOrEqual(900);
  });

  // The table of the README has these times. With one machine at a time, the three ends come one after the other.
  it.each([
    [1, 2, 1120],
    [2, 2, 780],
    [3, 3, 360],
    [4, 1, 1200],
  ])("is, for %i waiting jobs and the capacity %i, %i seconds", async (jobs, capacity, seconds) => {
    expect(await alarmAfter(jobs, capacity)).toBe(seconds);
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

describe("a program whose machines get bytes from the network", () => {
  it("records the traffic one time for each machine that is gone, in the metrics and in the log line of its record", async () => {
    const at = await programWith("192.0.2.7");
    await at.run(150);
    const measures = at.lines.flatMap((line) => (line.event === "machine-measure" ? [line.record] : []));
    expect(measures.length).toBeGreaterThanOrEqual(1);
    const values = (name: string) => at.memory.points.filter((point) => point.name === name);
    expect(values(MACHINE_SENT_METRIC).map((point) => point.value)).toEqual(measures.map((record) => record.traffic?.sent));
    expect(values(MACHINE_RECEIVED_METRIC).map((point) => point.value)).toEqual(measures.map((record) => record.traffic?.received));
    for (const point of values(MACHINE_SENT_METRIC)) {
      expect(point.value).toBeGreaterThan(0);
      expect(point.attributes).toEqual({ [ATTRIBUTES.size]: "small" });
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
    recorder.record({ ends, addresses: [], traffic: [] }, note(2, 60));
    expect(memory.points.map((point) => point.attributes?.[ATTRIBUTES.end])).toEqual(["job.completed", "timer.register", "provider.failed"]);
    expect(memory.points.map((point) => point.attributes?.[ATTRIBUTES.address])).toEqual(["unknown", "unknown", "unknown"]);
    expect(memory.gauges()).toEqual({ [ALARM_METRICS["machines.unregistered"]]: 2, [ALARM_METRICS["jobs.starved"]]: 60 });
    expect(Object.fromEntries(memory.units)).toEqual({
      [MACHINE_ENDS_METRIC]: "{machine}",
      [MACHINE_ADDRESS_METRIC]: "s",
      [MACHINE_START_METRIC]: "s",
      [MACHINE_MEMORY_METRIC]: "By",
      [MACHINE_HOST_MEMORY_METRIC]: "By",
      [MACHINE_RECEIVED_METRIC]: "By",
      [MACHINE_SENT_METRIC]: "By",
      [ALARM_METRICS["machines.unregistered"]]: "{machine}",
      [ALARM_METRICS["jobs.starved"]]: "s",
      [PASS_METRICS.duration]: "s",
      [PASS_METRICS.failures]: "{request}",
      [PASS_METRICS.made]: "{machine}",
      [PASS_METRICS.destroys]: "{request}",
      [PASS_METRICS.removals]: "{request}",
      [PASS_METRICS.adopted]: "{machine}",
      [PASS_METRICS.machines]: "{machine}",
      [PASS_METRICS.waiting]: "{job}",
      [PASS_METRICS.firstRuns]: "{run}",
      [PASS_METRICS.firstMachines]: "{machine}",
      [PASS_METRICS.firstBadLines]: "{line}",
      [PASS_METRICS.machinePhase]: "s",
      [PASS_METRICS.jobPhase]: "s",
    });
  });

  it("does not count a run of the first list again after a pass that could not read its repository, the list or the machines", () => {
    const memory = memoryMeter();
    const recorder = dispatchMetrics(memory.meter);
    const run = { repository: REPO, runId: 100, runAttempt: 1 };
    const base: PassReport = {
      at: 0,
      read: 0,
      listed: true,
      viewed: [REPO],
      jobs: [],
      asked: [],
      stopped: false,
      steps: [],
      adopted: [],
      destroys: [],
      removals: [],
      made: [],
      waits: [],
      wanted: [{ run, rank: 1, jobs: 1, line: 1 }],
      first: { runs: 1, made: 0, total: 0, bad: 0, error: null },
      failures: [],
      lives: [],
      cut: false,
    };
    const none = { wanted: [], first: { runs: 0, made: 0, total: 0, bad: 0, error: null } };
    const count = (change: Partial<PassReport>): number => {
      recorder.record({ ends: [], addresses: [], traffic: [] }, note(0, 0), { report: { ...base, ...change }, seconds: 1, machines: [], jobs: [] });
      return memory.points.filter((point) => point.name === PASS_METRICS.firstRuns).reduce((sum, point) => sum + point.value, 0);
    };
    expect(count({})).toBe(1);
    for (const gap of [{ viewed: [] }, { first: { ...none.first, error: "no disk" } }, { listed: false }, { stopped: null }, { stopped: true }]) {
      expect(count({ ...none, ...gap })).toBe(1);
      expect(count({})).toBe(1);
    }
    // A run that left the list in a full pass, and then comes back, starts to want a machine again.
    expect(count(none)).toBe(1);
    expect(count({})).toBe(2);
  });

  it("gives the time of each start, with the mark of a spare", () => {
    const memory = memoryMeter();
    const starts = [
      { machine: "rd-1", size: "small", spare: true, seconds: 4 },
      { machine: "rd-2", size: null, spare: false, seconds: 40 },
    ];
    dispatchMetrics(memory.meter).record({ ends: [], addresses: [], traffic: [], starts }, note(0, 0));
    expect(memory.points).toEqual([
      { name: MACHINE_START_METRIC, value: 4, attributes: { [MACHINE_SPARE_ATTRIBUTE]: true, [ATTRIBUTES.size]: "small" } },
      { name: MACHINE_START_METRIC, value: 40, attributes: { [MACHINE_SPARE_ATTRIBUTE]: false } },
    ]);
  });

  it("gives the highest memory of each machine in bytes, with the name of its job", () => {
    const memory = memoryMeter();
    const peaks = [
      { machine: "rd-1", size: "small", job: "e2e", guestMb: 1_024 },
      { machine: "rd-2", size: null, job: null, guestMb: 3 },
    ];
    const hostPeaks = [{ machine: "rd-1", size: "small", job: "e2e", hostMb: 2_048 }];
    dispatchMetrics(memory.meter).record({ ends: [], addresses: [], traffic: [], peaks, hostPeaks }, note(0, 0));
    expect(memory.points).toEqual([
      { name: MACHINE_MEMORY_METRIC, value: 1_073_741_824, attributes: { [ATTRIBUTES.size]: "small", [JOB_NAME_ATTRIBUTE]: "e2e" } },
      { name: MACHINE_MEMORY_METRIC, value: 3_145_728, attributes: {} },
      { name: MACHINE_HOST_MEMORY_METRIC, value: 2_147_483_648, attributes: { [ATTRIBUTES.size]: "small", [JOB_NAME_ATTRIBUTE]: "e2e" } },
    ]);
  });

  it("uses the meter of the process when there is no other meter, and does nothing without an OpenTelemetry SDK", () => {
    expect(() => dispatchMetrics().record({ ends: [{ machine: "a", size: "small", end: "job.completed", addressed: true }], addresses: [], traffic: [] }, note(0, 0))).not.toThrow();
  });

  it("has a saved query with the threshold of each alarm", () => {
    expect(ALARM_QUERIES).toEqual([
      { kind: "machines.unregistered", query: "max(runner_dispatch_machine_unregistered) >= 3" },
      { kind: "jobs.starved", query: "max(runner_dispatch_job_starved) >= 3600" },
    ]);
  });
});

describe("a program with spares", () => {
  const settings = { ...(doc()["settings"] as object), spares: { small: 1 } };

  it("gives the counts of the spares to the gauges and to the log, one time for each change", async () => {
    const at = await programWith("192.0.2.9", { over: { settings } });
    await at.run(5);
    const gauges = (): unknown => [SPARE_METRICS.wanted, SPARE_METRICS.ready, SPARE_METRICS.total].map((name) => at.memory.gauges()[name]);
    expect(gauges()).toEqual([1, 0, 1]);
    await at.run(60);
    expect(gauges()).toEqual([1, 1, 1]);
    const logged = at.lines.flatMap((line) => (line.event === "pass" && line.report.spares !== undefined ? [line.report.spares] : []));
    expect(logged.map((each) => each.ready)).toContain(1);
    expect(logged.length).toBeLessThan(8);
  });

  it("has no gauge of the spares without the field", async () => {
    const at = await programWith("192.0.2.9");
    await at.run(5);
    expect(Object.keys(at.memory.gauges()).filter((name) => name.includes("spare"))).toEqual([]);
  });

  it("refuses the field with no Proxmox VE", () => {
    const read = parseProgram(doc({ settings, proxmox: undefined, folder: { root: "/run/runner-dispatch/folders" } }));
    expect(read.ok ? [] : read.problems).toEqual(["The settings have the field spares, but the document has no field proxmox. Only Proxmox VE makes spares."]);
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

const TOPIC = "topic-of-the-owner-7f3a";

/** This function starts a stand-in of an ntfy server with a list of replies. The last reply stays for each later request. */
const ntfy = (...replies: ScriptedReply[]) => startScriptedServer({ routes: [{ method: "POST", path: `/${TOPIC}`, replies }] });

describe("a program with a push, whose machines get no address", () => {
  const capture = captureTelemetry();
  let unregister = (): void => {};
  beforeEach(async () => {
    await capture.reset();
    unregister = capture.register();
  });
  afterEach(() => unregister());
  afterAll(() => capture.shutdown());

  const start = (server: string) => programWith(null, { over: { push: { server } }, secrets: { ...SECRETS, ntfy: TOPIC }, ownMeter: false });

  it("gives the metric of the end kind, the event of the alarm and one push with a span", async () => {
    const server = await ntfy({ status: 200 });
    try {
      const at = await start(server.url);
      await at.run(360);

      const ends = (await capture.metricPoints()).filter((point) => point.name === MACHINE_ENDS_METRIC);
      expect(ends.map((point) => point.attributes)).toEqual([{ [ATTRIBUTES.end]: "timer.register", [ATTRIBUTES.size]: "small", [ATTRIBUTES.address]: "absent" }]);

      expect(server.requests.map((request) => [request.method, request.target, request.fields["title"], request.fields["priority"]])).toEqual([
        ["POST", `/${TOPIC}`, "runner-dispatch rd: machines.unregistered", "high"],
      ]);
      expect(server.requests[0]?.body).toContain("The last 3 machines ended with no registration");

      const records = await capture.logRecords();
      const events = records.filter((record) => record.eventName === ALARM_EVENT_NAME);
      expect(events.map((record) => [record.severityText, record.attributes["runner_dispatch.alarm.kind"], record.attributes["runner_dispatch.alarm.on"]])).toEqual([
        ["WARN", "machines.unregistered", true],
      ]);

      const spans = await capture.spans();
      expect(spans.filter((span) => span.name.includes("notify.send"))).toHaveLength(1);
      const seen = JSON.stringify([spans.map((span) => [span.name, span.attributes, span.events]), records.map((record) => [record.body, record.attributes]), at.lines]);
      expect(seen).not.toContain(TOPIC);
    } finally {
      await server.close();
    }
  });

  it("tries a push that failed again after the wait, and it stops after the push that a server takes", async () => {
    const server = await ntfy({ status: 500 }, { status: 200 });
    try {
      const at = await start(server.url);
      let tries: number[] = [];
      for (let second = 0; second < 600; second += 5) {
        await at.run(5);
        if (server.requests.length > tries.length) tries = [...tries, second];
      }
      expect(server.requests.map((request) => request.reply)).toEqual([0, 1]);
      expect((tries[1] ?? 0) - (tries[0] ?? 0)).toBe(PUSH_RETRY_MS / 1000);

      const failed = "The push of the alarm machines.unregistered failed: The ntfy server gave HTTP 500";
      expect(at.lines.flatMap((line) => (line.event === "problem" ? [line.text] : []))).toEqual([failed]);
      const errors = (await capture.logRecords()).filter((record) => record.body === failed);
      expect(errors.map((record) => [record.severityText, record.attributes["exception.message"]])).toEqual([["ERROR", "The ntfy server gave HTTP 500"]]);
    } finally {
      await server.close();
    }
  });
});

describe("the push of a program", () => {
  const problemsOf = (push: unknown): readonly string[] => {
    const read = parseProgram(doc({ push }));
    return read.ok ? [] : read.problems;
  };

  it("is off without the field push, and takes a server of http or https", () => {
    const read = parseProgram(doc());
    expect(read.ok && read.value.push).toBe(null);
    for (const push of [{}, { server: "http://ntfy.lan:8080" }, { server: "https://ntfy.example/base/" }]) expect(problemsOf(push)).toEqual([]);
  });

  it("refuses a bad server and an unknown field, such as the topic", () => {
    for (const server of ["ftp://ntfy.example", "https://user@ntfy.example", "https://ntfy.example/?auth=1", 5]) {
      expect(problemsOf({ server })).toEqual(["The field push.server is not an http or https URL with no query and no user."]);
    }
    expect(problemsOf({ topic: "x" })).toEqual(['The field push has the unknown field "topic".']);
    expect(problemsOf("yes")).toEqual(["The field push is not an object."]);
  });

  it("needs the topic as a secret, and no problem text has the topic", () => {
    const env = { [SECRET_VARIABLES.github]: GITHUB_TOKEN };
    expect(readSecrets(env, { proxmox: false, ntfy: true })).toEqual({ ok: false, problems: ["The variable RUNNER_DISPATCH_NTFY_TOPIC is not set."] });
    expect(readSecrets({ ...env, [SECRET_VARIABLES.ntfy]: "a topic/with a path" }, { proxmox: false, ntfy: true })).toEqual({
      ok: false,
      problems: ['The variable RUNNER_DISPATCH_NTFY_TOPIC is not a topic of ntfy: 1 to 64 letters, digits, "_" or "-".'],
    });
    expect(readSecrets({ ...env, [SECRET_VARIABLES.ntfy]: TOPIC }, { proxmox: false, ntfy: true })).toEqual({ ok: true, value: { github: GITHUB_TOKEN, proxmox: null, ntfy: TOPIC } });
  });
});

describe("telemetryEnvironment", () => {
  it("gives the protocol of JSON, and keeps a protocol of the environment", () => {
    expect(telemetryEnvironment({ A: "1" })).toEqual({ A: "1", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" });
    expect(telemetryEnvironment({ OTEL_EXPORTER_OTLP_PROTOCOL: " " })["OTEL_EXPORTER_OTLP_PROTOCOL"]).toBe("http/json");
    expect(telemetryEnvironment({ OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf" })["OTEL_EXPORTER_OTLP_PROTOCOL"]).toBe("http/protobuf");
  });
});
