import { fakeClock } from "@mark1russell7/algebra/clock";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDispatcher } from "./dispatcher.ts";
import type { JobSource, MachineProvider } from "./ports.ts";
import { countingSuffix, fakeWorld } from "./testing.ts";

const REPO = "octo/app";
const NAME = "rd-100-1-00000000";
const RUN = { "vcs.owner.name": "octo", "vcs.repository.name": "app", "cicd.pipeline.run.id": "100", "runner_dispatch.run.attempt": 1 };

/** This function makes a dispatcher on a fake world with one job that waits. A test can change its two ports. */
const stage = (change: { source?: (world: JobSource) => JobSource; provider?: (world: MachineProvider) => MachineProvider } = {}) => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [
    { labels: ["run-100-1"], duration: 4000 },
  ]);
  const dispatcher = createDispatcher({
    rules: { repositories: [REPO], events: ["push"], actors: ["octo"] },
    times: { make: 60, register: 60, idle: 30, job: 600, retry: 5, retryMax: 40, pass: 10 },
    settings: { prefix: "rd", capacity: 1, sizes: ["small"], standard: "small" },
    source: change.source?.(world.source) ?? world.source,
    provider: change.provider?.(world.provider) ?? world.provider,
    now: () => clock.now(),
    suffix: countingSuffix(),
    stopped: () => false,
  });
  return { clock, pass: () => dispatcher.pass(new AbortController().signal) };
};

describe("the spans of the requests of a pass", () => {
  const capture = captureTelemetry();
  const manager = new AsyncLocalStorageContextManager();
  let unregister = (): void => {};
  beforeEach(async () => {
    context.setGlobalContextManager(manager.enable());
    await capture.reset();
    unregister = capture.register();
  });
  afterEach(() => {
    unregister();
    manager.disable();
    context.disable();
  });
  afterAll(() => capture.shutdown());

  const named = async (name: string): Promise<readonly ReadableSpan[]> => (await capture.spans()).filter((span) => span.name === name);

  it("gives one span for each request, with the names of the semantic conventions", async () => {
    const at = stage();
    for (let pass = 0; pass < 6; pass += 1) {
      await at.pass();
      await at.clock.advance(5000);
    }
    const make = await named("runner_dispatch.make");
    expect(make.map((span) => span.attributes)).toEqual([{ "cicd.worker.name": NAME, "runner_dispatch.machine.size": "small", ...RUN }]);
    expect((await named("runner_dispatch.register")).map((span) => span.attributes)).toEqual(make.map((span) => span.attributes));
    expect((await named("runner_dispatch.destroy")).map((span) => span.attributes["cicd.worker.name"])).toContain(NAME);
    const machines = await named("runner_dispatch.machines");
    expect(machines.map((span) => span.attributes["runner_dispatch.machine.count"]).slice(0, 2)).toEqual([0, 1]);
    expect((await named("runner_dispatch.views"))[0]?.attributes).toEqual({ "runner_dispatch.view.count": 1, "runner_dispatch.view.failed": 0 });
    expect((await capture.spans()).every((span) => span.status.code === SpanStatusCode.UNSET && span.instrumentationScope.name === "@mark1russell7/runner-dispatch")).toBe(true);
  });

  it("puts each span under the active span, thus the pass of a host has its requests", async () => {
    const at = stage();
    await trace.getTracer("host").startActiveSpan("host", async (span) => {
      await at.pass();
      span.end();
    });
    const spans = await capture.spans();
    const host = spans.find((span) => span.name === "host");
    const requests = spans.filter((span) => span.name !== "host");
    expect(requests.map((span) => span.name).sort()).toEqual(["runner_dispatch.machines", "runner_dispatch.make", "runner_dispatch.register", "runner_dispatch.views"]);
    for (const span of requests) expect(span.parentSpanContext?.spanId).toBe(host?.spanContext().spanId);
  });

  it("sets the status ERROR for a request that failed, and records no one-job configuration", async () => {
    let secret = "";
    const at = stage({
      provider: (world) => ({
        ...world,
        make: (request) => {
          secret = request.configuration;
          return Promise.reject(new TypeError(`The host refused ${request.configuration}.`));
        },
      }),
    });
    const report = await at.pass();
    expect(secret.length).toBeGreaterThan(0);
    expect(report.failures).toEqual([{ request: "make", target: NAME, text: '"The host refused [configuration]."' }]);
    const [make] = await named("runner_dispatch.make");
    expect(make?.status).toEqual({ code: SpanStatusCode.ERROR, message: "The host refused [configuration]." });
    expect(make?.events.map((event) => event.name)).toEqual(["exception"]);
    const all = await capture.spans();
    expect(JSON.stringify(all.map((span) => [span.attributes, span.status, span.events]))).not.toContain(secret);
  });

  it("keeps the class of the error of a request in error.type", async () => {
    const at = stage({ provider: (world) => ({ ...world, machines: () => Promise.reject(new TypeError("The host gave no list.")) }) });
    await at.pass();
    expect((await named("runner_dispatch.machines"))[0]).toMatchObject({ status: { code: SpanStatusCode.ERROR }, attributes: { "error.type": "TypeError" } });
  });

  it("sets the status ERROR for the views when one view failed", async () => {
    const { views: _views, ...rest } = fakeWorld({ clock: fakeClock(0), times: { boot: 1, connect: 1, destroy: 1 } }).source;
    const at = stage({ source: () => ({ ...rest, view: () => Promise.reject(new Error("no answer")) }) });
    await at.pass();
    expect((await named("runner_dispatch.views"))[0]).toMatchObject({
      status: { code: SpanStatusCode.ERROR, message: "Failed views: 1." },
      attributes: { "runner_dispatch.view.count": 1, "runner_dispatch.view.failed": 1 },
    });
  });
});
