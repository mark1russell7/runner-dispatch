/**
 * The calls to GitHub of the source of jobs, on the REST client of the program and a scripted server.
 * The server gives an `ETag` for each answer, an answer 304 for a list with no change, and refusals for the rate.
 */
import { createHash } from "node:crypto";
import { createGitHubSource, type GitHubAnswer, type GitHubApi, type GitHubRequest } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld, type FakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { fakeClock, type FakeClock } from "@mark1russell7/service/testing";
import type { RestClientOptions, RestExchange, RestReply } from "@procedures/gh";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restGitHubApi } from "./cli.ts";
import { doc, GITHUB_TOKEN, NO_APPS, REPO, SECRETS, wireOf } from "./fixtures.ts";
import { callName, GITHUB_ATTRIBUTES, GITHUB_METRICS, WAIT_CHANGE_MS, watchWaits, type GitHubWait } from "./github-calls.ts";
import { round } from "./index.ts";
import { parseProgram, prepareProgram, type LogLine } from "./program.ts";

const start = () => captureTelemetry();
let capture: ReturnType<typeof start>;
let unregister = (): void => {};
beforeEach(() => {
  capture = start();
  unregister = capture.register();
});
afterEach(async () => {
  unregister();
  await capture.shutdown();
});

const never = new AbortController().signal;
/** This constant has the times of a machine of the fake world. */
const TIMES = { boot: 2000, connect: 1000, destroy: 500 };

/** This record has the metrics of the calls. Each key has the values of the attributes. */
interface Metrics {
  readonly calls: Readonly<Record<string, unknown>>;
  readonly remaining: Readonly<Record<string, unknown>>;
  readonly wait: unknown;
}

/** This function reads the metrics of the calls one time. A second read gives only the new counts. */
const read = async (): Promise<Metrics> => {
  const { resourceMetrics } = await capture.metricReader.collect();
  const all = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
  const points = (name: string, ...keys: readonly string[]): Record<string, unknown> =>
    Object.fromEntries(
      (all.find((each) => each.descriptor.name === name)?.dataPoints ?? []).map((point) => [keys.map((key) => String(point.attributes[key])).join(" "), point.value]),
    );
  return {
    calls: points(GITHUB_METRICS.calls, GITHUB_ATTRIBUTES.call, GITHUB_ATTRIBUTES.answer),
    remaining: points(GITHUB_METRICS.remaining, GITHUB_ATTRIBUTES.resource),
    wait: points(GITHUB_METRICS.wait)[""],
  };
};

/** This function makes a server with an `ETag` for each answer, a primary limit and a time of refusals. An answer 304 costs nothing. */
const server = (clock: FakeClock, answer: (request: GitHubRequest) => Promise<GitHubAnswer> | GitHubAnswer) => {
  const sent: { readonly request: GitHubRequest; readonly status: number }[] = [];
  const state = { remaining: 5000, refuseUntil: Number.NEGATIVE_INFINITY };
  const headers = (more: Record<string, string> = {}): Record<string, string> => ({
    Date: new Date(clock.now()).toUTCString(),
    "X-RateLimit-Remaining": String(state.remaining),
    "X-RateLimit-Resource": "core",
    ...more,
  });
  const transport = async (exchange: RestExchange): Promise<RestReply> => {
    const url = new URL(exchange.url);
    const request: GitHubRequest = { method: exchange.method as GitHubRequest["method"], path: url.pathname, query: Object.fromEntries(url.searchParams), body: exchange.body ?? null };
    const reply = (status: number, body: unknown, more?: Record<string, string>): RestReply => {
      sent.push({ request, status });
      return { status, headers: headers(more), body };
    };
    if (clock.now() < state.refuseUntil) {
      state.remaining = 0;
      return reply(403, { message: "API rate limit exceeded" }, { "X-RateLimit-Reset": String(Math.ceil(state.refuseUntil / 1000)) });
    }
    if (state.remaining === 0) state.remaining = 5000;
    const { status, body } = await answer(request);
    const etag = `W/"${createHash("sha256").update(JSON.stringify(body)).digest("hex")}"`;
    if (exchange.method === "GET" && exchange.headers["if-none-match"] === etag) return reply(304, null, { ETag: etag });
    state.remaining -= 1;
    return reply(status, body, { ETag: etag });
  };
  return { sent, state, transport };
};

/** This function makes a source on the REST client of the program and a server. */
const sourceOf = (clock: FakeClock, answer: Parameters<typeof server>[1], options: Partial<RestClientOptions> = {}) => {
  const at = server(clock, answer);
  const waits: GitHubWait[] = [];
  const api = restGitHubApi({ token: GITHUB_TOKEN, transport: at.transport, clock, ...options }, (wait) => waits.push(wait));
  return { ...at, waits, source: createGitHubSource<AbortSignal>({ api }) };
};

/** This function adds a run with queued jobs to a world. */
const addRun = (world: FakeWorld, runId: number, jobs = 1): void => {
  const run = { repository: REPO, runId, runAttempt: 1, event: "push", headRepository: REPO, headBranch: "main", actor: "octo", triggeringActor: "octo" };
  world.addRun(
    run,
    Array.from({ length: jobs }, () => ({ labels: [`run-${String(runId)}-1`], duration: 4000 })),
  );
};
const answersOf = (world: FakeWorld, pageSize?: number) => {
  const { api } = fakeGitHubApi(world, pageSize === undefined ? {} : { pageSize });
  return (request: GitHubRequest): Promise<GitHubAnswer> => api.request(request, never);
};

describe("the calls of a pass", () => {
  it("costs nothing in a pass with no change, and gives the same view", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: TIMES });
    addRun(world, 100);
    const at = sourceOf(clock, answersOf(world));
    const first = await at.source.view(REPO, [], never);
    // Five lists of an open status, the newest runs, the jobs of the run and the runners.
    expect(at.sent.map((each) => each.status)).toEqual(Array.from({ length: 8 }, () => 200));
    const left = at.state.remaining;
    expect(await at.source.view(REPO, [], never)).toEqual(first);
    expect(at.sent.slice(8).map((each) => each.status)).toEqual(Array.from({ length: 8 }, () => 304));
    expect(at.state.remaining).toBe(left);
    const { calls, remaining, wait } = await read();
    expect(calls).toEqual({
      "runs ok": 5,
      "runs not-modified": 5,
      "runs-newest ok": 1,
      "runs-newest not-modified": 1,
      "jobs ok": 1,
      "jobs not-modified": 1,
      "runners ok": 1,
      "runners not-modified": 1,
    });
    expect(remaining).toEqual({ core: left });
    expect(wait).toBe(0);
  });

  it("sees a new job in a list that changed after an answer 304", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: TIMES });
    const at = sourceOf(clock, answersOf(world));
    expect((await at.source.view(REPO, [], never)).runs).toEqual([]);
    expect((await at.source.view(REPO, [], never)).runs).toEqual([]);
    addRun(world, 100, 2);
    const before = at.sent.length;
    const view = await at.source.view(REPO, [], never);
    expect(view.runs.map((run) => [run.run.runId, run.jobs.map((job) => job.status)])).toEqual([[100, ["queued", "queued"]]]);
    // Only the lists with the run changed. The other lists stay free.
    expect(at.sent.slice(before).filter((each) => each.status === 200).map((each) => callName(each.request.method, each.request.path, "status" in each.request.query))).toEqual([
      "runs",
      "runs-newest",
      "jobs",
    ]);
  });

  it("joins the stored page 1 and the new page 2 when only page 2 changed", async () => {
    const clock = fakeClock(0);
    const busy = new Set<number>();
    const runners = Array.from({ length: 150 }, (_, index) => index + 1);
    const at = sourceOf(clock, ({ path, query }) => {
      const list = path.endsWith("/runners") ? runners.map((id) => ({ id, name: `rd-${String(id)}`, status: "online", busy: busy.has(id), labels: [] })) : [];
      const page = Number(query["page"]);
      return { status: 200, body: { total_count: list.length, [path.endsWith("/runners") ? "runners" : "workflow_runs"]: list.slice((page - 1) * 100, page * 100) } };
    });
    await at.source.view(REPO, [], never);
    busy.add(120);
    const before = at.sent.length;
    const view = await at.source.view(REPO, [], never);
    expect(at.sent.slice(before).filter((each) => each.request.path.endsWith("/runners")).map((each) => [each.request.query["page"], each.status])).toEqual([
      ["1", 304],
      ["2", 200],
    ]);
    expect(view.runners.map((runner) => runner.runnerId)).toEqual(runners);
    expect(view.runners.filter((runner) => runner.busy).map((runner) => runner.runnerId)).toEqual([120]);
  });

  it("sends nothing from a refusal until the reset time, tells the wait one time, and then sees the job", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: TIMES });
    const at = sourceOf(clock, answersOf(world));
    await at.source.view(REPO, [], never);
    at.state.refuseUntil = 600_000;
    addRun(world, 100);
    await expect(at.source.view(REPO, [], never)).rejects.toThrow("status 403");
    const sent = at.sent.length;
    expect(at.waits).toEqual([{ waitMs: 601_000, remaining: 0, refusals: 1 }]);
    for (let pass = 0; pass < 20; pass += 1) {
      await clock.advance(20_000);
      await expect(at.source.view(REPO, [], never)).rejects.toThrow("waits");
    }
    expect(at.sent).toHaveLength(sent);
    expect(at.waits).toHaveLength(1);
    const during = await read();
    expect(during.wait).toBe(201);
    expect(during.calls).toMatchObject({ "runs refused": 1, "runs held": 20 });
    await clock.advance(201_000);
    expect((await at.source.view(REPO, [], never)).runs.map((run) => run.run.runId)).toEqual([100]);
    expect((await read()).wait).toBe(0);
  });

  it("waits for the time of a header retry-after", async () => {
    const clock = fakeClock(0);
    let refuse = true;
    let sent = 0;
    const waits: GitHubWait[] = [];
    const transport = (): Promise<RestReply> => {
      sent += 1;
      return Promise.resolve(refuse ? { status: 429, headers: { "retry-after": "120" }, body: null } : { status: 200, headers: {}, body: {} });
    };
    const api = restGitHubApi({ token: GITHUB_TOKEN, transport, clock }, (wait) => waits.push(wait));
    const request = { method: "GET", path: `/repos/${REPO}/actions/runners`, query: {}, body: null } as const;
    expect((await api.request(request, never)).status).toBe(429);
    refuse = false;
    await clock.advance(59_000);
    await expect(api.request(request, never)).rejects.toThrow("waits 61000 ms");
    expect(sent).toBe(1);
    expect(waits).toEqual([{ waitMs: 120_000, remaining: null, refusals: 1 }]);
    await clock.advance(61_000);
    expect((await api.request(request, never)).status).toBe(200);
  });

  it("never loses a job: each view is equal to a view of full answers", async () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant("run" as const), jobs: fc.integer({ min: 1, max: 4 }) }),
      fc.record({ kind: fc.constant("runner" as const), run: fc.nat({ max: 5 }) }),
      fc.record({ kind: fc.constant("time" as const), ms: fc.integer({ min: 0, max: 5000 }) }),
      fc.record({ kind: fc.constant("refusal" as const), ms: fc.integer({ min: 120_000, max: 600_000 }) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), fc.integer({ min: 1, max: 3 }), fc.constantFrom(1, 3, 1000), async (steps, pageSize, cacheEntries) => {
        const clock = fakeClock(0);
        const world = fakeWorld({ clock, times: TIMES });
        const answers = answersOf(world, pageSize);
        const at = sourceOf(clock, answers, { cacheEntries, pointsPerMinute: 1_000_000 });
        const full = createGitHubSource<AbortSignal>({ api: { request: (request) => answers(request) } as GitHubApi<AbortSignal> });
        let runs = 0;
        for (const [index, each] of steps.entries()) {
          if (each.kind === "run") addRun(world, 100 + (runs += 1), each.jobs);
          else if (each.kind === "runner") await world.registry.register(REPO, `rd-${String(index)}`, [`run-${String(100 + each.run)}-1`], never);
          else if (each.kind === "time") await clock.advance(each.ms);
          else {
            at.state.refuseUntil = clock.now() + each.ms;
            await expect(at.source.view(REPO, [], never)).rejects.toThrow();
            // The headers of the time have whole seconds, thus the client waits some seconds more.
            await clock.advance(each.ms + 5000);
          }
          expect(await at.source.view(REPO, [], never)).toEqual(await full.view(REPO, [], never));
        }
      }),
      { numRuns: 60, seed: seedOf("github-calls/never-loses-a-job") },
    );
  });
});

describe("callName", () => {
  it("names each call of the source, with and without the path of the base URL", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: TIMES });
    addRun(world, 100);
    const { api, requests } = fakeGitHubApi(world);
    const source = createGitHubSource({ api });
    await source.view(REPO, [{ repository: REPO, runId: 7, runAttempt: 1 }], never);
    const { runnerId } = await source.register({ repository: REPO, name: "rd-1", labels: ["run-100-1"] }, never);
    await source.remove(REPO, runnerId, never);
    const names = requests().map(({ method, path, query }) => callName(method, `/api/v3${path}`, "status" in query));
    expect(new Set(names)).toEqual(new Set(["runs", "runs-newest", "run", "jobs", "runners", "register", "remove"]));
    expect(callName("GET", "/orgs/octo/actions/runner-groups/3", false)).toBe("runner-group");
    expect(callName("GET", "/orgs/octo/actions/runner-groups/3/repositories", false)).toBe("runner-group-repositories");
    expect(callName("DELETE", `/repos/${REPO}/actions/runs`, false)).toBe("other");
  });
});

describe("the count of a call that fails", () => {
  it("counts another status and a call with no answer as an error, and lets the error go on", async () => {
    let lost = false;
    const transport = (): Promise<RestReply> => (lost ? Promise.reject(new TypeError("no route")) : Promise.resolve({ status: 502, headers: { "x-ratelimit-remaining": "x" }, body: null }));
    const api = restGitHubApi({ token: GITHUB_TOKEN, transport });
    const request = { method: "GET", path: `/repos/${REPO}/actions/runners`, query: {}, body: null } as const;
    expect((await api.request(request, never)).status).toBe(502);
    lost = true;
    await expect(api.request(request, never)).rejects.toThrow("no route");
    const { calls, remaining } = await read();
    expect(calls).toEqual({ "runners error": 2 });
    expect(remaining).toEqual({});
  });
});

describe("watchWaits", () => {
  it("tells a wait one time, a longer wait again, and a short wait after the end of the first", () => {
    let now = 0;
    const told: number[] = [];
    const watch = watchWaits(() => now, (wait) => told.push(wait.waitMs));
    const see = (waitMs: number): void => watch({ waitMs, remaining: null, refusals: 0 });
    see(0);
    see(60_000);
    see(60_000 + WAIT_CHANGE_MS);
    expect(told).toEqual([60_000]);
    see(60_001 + WAIT_CHANGE_MS);
    expect(told).toHaveLength(2);
    now = 70_000;
    see(1000);
    expect(told).toEqual([60_000, 60_001 + WAIT_CHANGE_MS, 1000]);
  });
});

describe("the program", () => {
  it("writes one line for a wait, and makes the machine of the waiting job after it", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: TIMES });
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], address: () => null });
    addRun(world, 100);
    const at = server(clock, answersOf(world));
    at.state.refuseUntil = 100_000;
    const program = parseProgram(doc());
    if (!program.ok) throw new Error(program.problems.join(" "));
    const lines: LogLine[] = [];
    const prepared = await prepareProgram(program.value, SECRETS, {
      github: ({ url, token, onWait }) => restGitHubApi({ token, baseUrl: url, transport: at.transport, clock }, onWait),
      proxmox: () => wireOf(pve.api),
      folders: () => {
        throw new Error("The test has no folders.");
      },
      exists: () => Promise.resolve(false),
      firstList: () => Promise.resolve(null),
      slotGrant: () => Promise.reject(new Error("The test reads no grant.")),
      ...NO_APPS,
      log: (line) => lines.push(line),
      clock,
      suffix: countingSuffix(),
      random: () => 0,
    });
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const passes = (count: number, seconds: number) =>
      round({ ...prepared.value.parts, passes: count, sleep: seconds, wait: async (ms) => void (await clock.advance(ms)) }, never);
    const made = () => lines.flatMap((line) => (line.event === "pass" ? line.report.made : []));
    await passes(4, 10);
    expect(at.sent).toHaveLength(1);
    expect(made()).toEqual([]);
    expect(lines.filter((line) => line.event === "github-wait")).toEqual([{ event: "github-wait", wait: { waitMs: 101_000, remaining: 0, refusals: 1 }, credential: "token" }]);
    const records = await capture.logRecords();
    expect(records.filter((record) => record.eventName === "runner_dispatch.github_wait")).toEqual([
      expect.objectContaining({
        severityText: "WARN",
        body: "The limit of the rate of GitHub holds the calls for 101 seconds.",
        attributes: expect.objectContaining({ "runner_dispatch.github.wait.seconds": 101, "runner_dispatch.github.remaining": 0, "runner_dispatch.github.refusals": 1 }) as unknown,
      }),
    ]);
    await clock.advance(101_000);
    await passes(1, 10);
    expect(made()).toHaveLength(1);
  });
});
