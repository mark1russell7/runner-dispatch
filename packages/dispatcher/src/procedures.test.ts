import { DISPATCH_STATUS_FORMAT, type DispatchSettings, type DispatchStatus, type MachineTimes, type RunRecord, type TrustRules, type WaitReason } from "@mark1russell7/runner-dispatch";
import { countingSuffix, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { callerOf, metricsInterceptor, tracingInterceptor, type InvocationSpan } from "@procedures/client";
import { fakeClock } from "@mark1russell7/service/testing";
import { describe, expect, it } from "vitest";
import { dispatcherFor } from "./index.ts";
import { dispatcherModule, STATUS_PATH, statusProcedure } from "./procedures.ts";

const REPO = "octo/app";
const RULES: TrustRules = { repositories: [REPO], events: ["push"], actors: ["octo"] };
const TIMES: MachineTimes = { make: 60, register: 60, idle: 30, job: 600, retry: 5, retryMax: 40, pass: 10 };
const SETTINGS: DispatchSettings = { prefix: "rd", capacity: 3, sizes: ["small"], standard: "small" };

const runRecord = (runId: number, over: Partial<RunRecord> = {}): RunRecord => ({
  repository: REPO,
  runId,
  runAttempt: 1,
  event: "push",
  headRepository: REPO,
  actor: "octo",
  triggeringActor: "octo",
  ...over,
});

/** This function makes a dispatcher on a fake world with a trusted run and a run from a fork, and does two passes. */
const twoPasses = async () => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  world.addRun(runRecord(100), [{ labels: ["run-100-1"], duration: 60_000 }]);
  world.addRun(runRecord(101, { headRepository: "evil/app", actor: "evil", triggeringActor: "evil" }), [{ labels: ["run-101-1"], duration: 1000 }]);
  const dispatcher = dispatcherFor({
    rules: RULES,
    times: TIMES,
    settings: SETTINGS,
    source: world.source,
    provider: world.provider,
    stopped: () => false,
    clock,
    suffix: countingSuffix(),
  });
  const signal = new AbortController().signal;
  for (let pass = 0; pass < 2; pass += 1) {
    await dispatcher.pass(signal);
    await clock.advance(5000);
  }
  return { world, dispatcher };
};

describe("the procedure dispatcher.status", () => {
  it("gives the status of the dispatcher in one typed call: the runner with its job and its rule, and the held run of the fork", async () => {
    const { dispatcher } = await twoPasses();
    const call = callerOf(dispatcherModule(dispatcher));
    const status = await call<DispatchStatus>([...STATUS_PATH], {});
    expect(status).toEqual(dispatcher.status());
    expect(status.format).toBe(DISPATCH_STATUS_FORMAT);
    expect(status.capacity).toBe(SETTINGS.capacity);
    expect(status.runners).toHaveLength(1);
    expect(status.runners[0]?.job?.status).toBe("in_progress");
    expect(status.runners[0]?.trust).toEqual({ trusted: true, repository: REPO, event: "push", actor: "octo", triggeringActor: "octo" });
    expect(status.queue).toEqual([expect.objectContaining({ reason: "trust", held: true, trust: expect.objectContaining({ trusted: false }) })]);
  });

  it("changes nothing: the call sends no request to the world", async () => {
    const { world, dispatcher } = await twoPasses();
    const events = world.events().length;
    const state = dispatcher.state();
    await callerOf(dispatcherModule(dispatcher))([...STATUS_PATH], {});
    expect(world.events()).toHaveLength(events);
    expect(dispatcher.state()).toBe(state);
  });

  it("declares that it reads and writes nothing, thus a read-only host can serve it", () => {
    const procedure = statusProcedure({ status: () => ({ format: DISPATCH_STATUS_FORMAT, at: null, stopped: null, runners: [], queue: [] }) });
    expect(procedure.path).toEqual(["dispatcher", "status"]);
    expect(procedure.metadata?.effects).toEqual({ reads: ["runner-dispatch"], writes: [], idempotent: true, destructive: false });
  });

  it("refuses an input with a field", async () => {
    const { dispatcher } = await twoPasses();
    await expect(callerOf(dispatcherModule(dispatcher))([...STATUS_PATH], { machine: "rd-1" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("gives a queue with each reason of a wait", async () => {
    const reasons: Readonly<Record<WaitReason, true>> = { trust: true, label: true, stop: true, provider: true, backoff: true, capacity: true, slots: true, after: true, claim: true, arbiter: true, leftover: true };
    const queue = (Object.keys(reasons) as WaitReason[]).map((reason) => ({ run: { repository: REPO, runId: 100, runAttempt: 1 }, jobs: 1, queued: [1], reason, held: false, text: "", trust: null }));
    const call = callerOf(dispatcherModule({ status: () => ({ format: DISPATCH_STATUS_FORMAT, at: 0, stopped: false, runners: [], queue }) }));
    expect((await call<DispatchStatus>([...STATUS_PATH], {})).queue).toEqual(queue);
  });

  it("refuses a status that is not a record dispatch-status/1", async () => {
    const call = callerOf(dispatcherModule({ status: () => ({ format: "other/1" }) as unknown as DispatchStatus }));
    await expect(call([...STATUS_PATH], {})).rejects.toMatchObject({ code: "OUTPUT_VALIDATION_ERROR" });
  });
});

describe("the telemetry of the procedure", () => {
  it("makes one span for each call, with the key of the procedure and its status", async () => {
    const { dispatcher } = await twoPasses();
    const spans: InvocationSpan[] = [];
    const call = callerOf(dispatcherModule(dispatcher));
    await call([...STATUS_PATH], {}, { interceptors: [tracingInterceptor({ onSpan: (span) => spans.push(span) })] });
    await expect(call([...STATUS_PATH], { bad: 1 }, { interceptors: [tracingInterceptor({ onSpan: (span) => spans.push(span) })] })).rejects.toThrow();
    expect(spans.map((span) => [span.key, span.status])).toEqual([
      ["dispatcher.status", "ok"],
      ["dispatcher.status", "error"],
    ]);
    expect(spans[1]?.code).toBe("VALIDATION_ERROR");
    expect(spans.every((span) => /^[0-9a-f]{32}$/.test(span.traceId))).toBe(true);
  });

  it("counts the calls, the errors and the time of the procedure", async () => {
    const { dispatcher } = await twoPasses();
    const metrics = metricsInterceptor();
    const call = callerOf(dispatcherModule(dispatcher));
    await call([...STATUS_PATH], {}, { interceptors: [metrics.interceptor] });
    await call([...STATUS_PATH], {}, { interceptors: [metrics.interceptor] });
    await expect(call([...STATUS_PATH], { bad: 1 }, { interceptors: [metrics.interceptor] })).rejects.toThrow();
    expect(metrics.snapshot()["dispatcher.status"]).toMatchObject({ calls: 3, errors: 1 });
  });
});
