import { faultPlanOf, type Fault } from "@mark1russell7/rigor-chaos";
import { startFaultProxy } from "@mark1russell7/rigor-proxy";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { ClaimRequest } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { embeddedProcess, localDev, service } from "@mark1russell7/service";
import { fakeClock } from "@mark1russell7/service/testing";
import { callerOf, createRegistry, hostPolicy, ms } from "@procedures/client";
import { createProcedureHost, LOCAL_LISTENER_KNOBS } from "@procedures/peer";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { askArbiter, CLAIMS_PATH, claimsModule, memoryArbiter } from "./claims.ts";
import { nodePorts } from "./cli.ts";
import { doc, REPO, SECRETS, wireOf } from "./fixtures.ts";
import { dispatcherFor } from "./index.ts";
import { parseProgram, prepareProgram, type LogLine } from "./program.ts";
import { statusHost } from "./status-host.ts";
import { CLAIM_EVENT_NAME, CLAIM_METRIC, CLAIM_OUTCOME_ATTRIBUTE, claimMetrics, type DispatchMeter } from "./telemetry.ts";

const s = (value: number) => ({ value, unit: "s" });
const capture = captureTelemetry();
const closers: (() => Promise<unknown>)[] = [];
let unregister = (): void => {};
beforeEach(async () => {
  await capture.reset();
  unregister = capture.register();
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  unregister();
});
afterAll(() => capture.shutdown());

/** This function starts an arbiter on a free port of the loopback address, and gives its port and its requests. */
const startArbiter = async () => {
  const asked: ClaimRequest[] = [];
  const memory = memoryArbiter(() => 0);
  const host = createProcedureHost({
    name: "arbiter",
    registry: createRegistry(
      claimsModule({
        take: (request) => {
          asked.push(request);
          return memory.take(request);
        },
      }),
    ),
    policy: hostPolicy({ expose: ["claims.take"], strictCalls: true, timeout: ms(5_000) }),
    faces: { http: { basePath: "/api", expose: ["claims.take"] } },
    listen: [{ name: "http", host: "127.0.0.1", port: 0, faces: ["http"], knobs: LOCAL_LISTENER_KNOBS }],
    probes: false,
    logger: { log: () => {} },
  });
  const builder = service("arbiter-test").readiness({ type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 }).liveness({ type: "window", failAfter: s(45) }).startup(s(10)).profile(localDev);
  const life = await host.declare(builder).run({ process: embeddedProcess() });
  closers.push(async () => {
    await life.shutdown("The test ended.");
    return life.done;
  });
  const url = host.info.endpoints().find((endpoint) => endpoint.type === "http")?.address ?? "";
  return { url, port: Number(new URL(url).port), asked };
};

/** This function gives the URL of a faulty link to the arbiter. Each request makes a new connection, in the order of the calls. */
const linkTo = async (port: number, faults: readonly Fault[]): Promise<string> => {
  const proxy = await startFaultProxy({ target: { host: "127.0.0.1", port }, plan: faultPlanOf([...faults]), protocol: "http" });
  closers.push(() => proxy.close());
  return `http://127.0.0.1:${proxy.port}/api`;
};

/** This function makes the dispatchers of two programs. Each has its own Proxmox VE, and the two see the same queued job. */
const programs = async (urls: { readonly rda: string | null; readonly rdb: string | null }) => {
  const clock = fakeClock(0);
  const start = async (prefix: "rda" | "rdb") => {
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [{ labels: ["run-100-1"], duration: 4000 }]);
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const wire = wireOf(pve.api);
    const lines: LogLine[] = [];
    const url = urls[prefix];
    const settings = { format: "dispatch-settings/1", prefix, capacity: 2, sizes: ["small"], standard: "small" };
    const read = parseProgram(doc({ settings, ...(url === null ? {} : { claims: { url } }) }));
    if (!read.ok) throw new Error(read.problems.join(" "));
    const ports = nodePorts(() => {}, {
      github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
      proxmox: () => wire,
      exists: () => Promise.resolve(false),
      log: (line) => lines.push(line),
      clock,
    });
    const prepared = await prepareProgram(read.value, SECRETS, ports);
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const { parts } = prepared.value;
    const dispatcher = dispatcherFor({ ...parts, clock, suffix: countingSuffix() });
    const jobs: (number | undefined)[] = [];
    const pass = async () => {
      const report = await dispatcher.pass(new AbortController().signal);
      parts.onReport(report);
      jobs.push(...report.asked.map((each) => each.jobId));
      return report;
    };
    return { pass, jobs, lines };
  };
  return { a: await start("rda"), b: await start("rdb") };
};

describe("two programs that serve one repository, with an arbiter over HTTP", () => {
  it("start two machines for one job without the field claims", async () => {
    const { a, b } = await programs({ rda: null, rdb: null });
    await Promise.all([a.pass(), b.pass()]);
    expect(a.jobs).toHaveLength(1);
    expect(b.jobs).toEqual(a.jobs);
  });

  it("start one machine for the job when the link of one program is cut before and after the arbiter gave the claim", async () => {
    const arbiter = await startArbiter();
    // Connection 0 ends before the request. Connection 1 loses the answer after the arbiter kept the claim.
    const link = await linkTo(arbiter.port, [
      { connection: 0, direction: "up", at: { frame: 0 }, kind: "reset" },
      { connection: 1, direction: "down", at: { frame: 0 }, kind: "reset" },
    ]);
    const { a, b } = await programs({ rda: link, rdb: arbiter.url });
    const cut = await a.pass();
    expect(cut).toMatchObject({ made: [], claims: [{ outcome: "silent" }], failures: [{ request: "claim" }], waits: [{ reason: "arbiter" }] });
    expect(arbiter.asked).toEqual([]);
    const lost = await a.pass();
    expect(lost).toMatchObject({ made: [], claims: [{ outcome: "silent" }] });
    expect(arbiter.asked.map((each) => each.holder)).toEqual(["rda"]);
    // The claim is with the first program, which does not know it. The second program must not start a machine.
    expect(await b.pass()).toMatchObject({ made: [], claims: [{ outcome: "refused", holder: "rda" }], waits: [{ reason: "claim" }] });
    expect((await a.pass()).made).toHaveLength(1);
    expect([...a.jobs, ...b.jobs]).toHaveLength(1);

    const events = (await capture.logRecords()).filter((record) => record.eventName === CLAIM_EVENT_NAME);
    expect(events.map((record) => [record.attributes["runner_dispatch.prefix"], record.severityText, record.attributes[CLAIM_OUTCOME_ATTRIBUTE]])).toEqual([
      ["rda", "WARN", "silent"],
      ["rdb", "INFO", "refused"],
      ["rda", "INFO", "granted"],
    ]);
    const outcomes = (await capture.metricPoints()).filter((point) => point.name === CLAIM_METRIC).map((point) => point.attributes[CLAIM_OUTCOME_ATTRIBUTE]);
    expect([...new Set(outcomes)].sort()).toEqual(["granted", "refused", "silent"]);
    const spans = (await capture.spans()).filter((span) => span.name.includes("claims"));
    expect(spans.length).toBeGreaterThanOrEqual(4);
    expect(b.lines.some((line) => line.event === "pass" && line.report.claims?.[0]?.outcome === "refused")).toBe(true);
  });
});

describe("the procedure claims.take", () => {
  const ask: ClaimRequest = { repository: REPO, jobId: 7, holder: "rda", seconds: 60 };

  it("gives a claim to one holder, and refuses a request with a wrong shape", async () => {
    const call = callerOf(claimsModule(memoryArbiter(() => 0)));
    expect(await call([...CLAIMS_PATH], ask)).toEqual({ granted: true, holder: "rda", seconds: 60 });
    expect(await call([...CLAIMS_PATH], { ...ask, holder: "rdb" })).toEqual({ granted: false, holder: "rda", seconds: 60 });
    for (const over of [{ jobId: 0 }, { holder: "" }, { seconds: -1 }, { more: 1 }]) await expect(call([...CLAIMS_PATH], { ...ask, ...over })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("is not for the read-only status host", () => {
    expect(() => statusHost({ module: claimsModule(memoryArbiter(() => 0)), port: 0 })).toThrow("claims.take");
  });

  it("ends at the time limit for an arbiter that does not answer", async () => {
    const arbiter = await startArbiter();
    const link = await linkTo(arbiter.port, [{ connection: 0, direction: "down", at: { frame: 0 }, kind: "stall", ms: 3_000 }]);
    await expect(askArbiter(link, ask, new AbortController().signal, 200)).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});

describe("claimMetrics", () => {
  it("records the time of each request in seconds, by outcome", () => {
    const points: unknown[] = [];
    const meter = { createHistogram: () => ({ record: (value: number, attributes: unknown) => points.push([value, attributes]) }) } as unknown as DispatchMeter;
    claimMetrics("rd", meter).record([
      { jobId: 1, outcome: "granted", holder: "rd", ms: 250 },
      { jobId: 2, outcome: "silent", holder: null, ms: 5000 },
    ]);
    expect(points).toEqual([
      [0.25, { [CLAIM_OUTCOME_ATTRIBUTE]: "granted" }],
      [5, { [CLAIM_OUTCOME_ATTRIBUTE]: "silent" }],
    ]);
  });
});

describe("the field claims of a program", () => {
  it("refuses a field that is not an object with the URL of a host", () => {
    const problemsOf = (claims: unknown): readonly string[] => {
      const read = parseProgram(doc({ claims }));
      return read.ok ? [] : read.problems;
    };
    expect(problemsOf(7)).toEqual(["The field claims is not an object."]);
    expect(problemsOf({ url: "ftp://a.example", file: 1 })).toEqual(['The field claims has the unknown field "file".', expect.stringMatching(/^The field claims\.url /)]);
    const read = parseProgram(doc({ claims: { url: "http://192.0.2.7:9470/api/" } }));
    expect(read.ok && read.value.claims).toEqual({ url: "http://192.0.2.7:9470/api" });
  });
});
