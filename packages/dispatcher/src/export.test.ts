/**
 * The whole program as a service, with an endpoint of OTLP: the spans, the metrics, the log records and the alarm get to a stand-in of the sink.
 * The program starts no SDK of its own: `run()` of `@mark1russell7/service` starts the context of `@mark1russell7/otel-ts`.
 */
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { startOtlpCollector } from "@mark1russell7/rigor-testkit/otlp";
import { fakeClock, fakeProcess } from "@mark1russell7/service/testing";
import { afterAll, describe, expect, it, vi } from "vitest";
import { main, type CliIo } from "./cli.ts";
import { doc, GITHUB_TOKEN, PROXMOX_TOKEN, REPO, wireOf } from "./fixtures.ts";
import { ALARM_EVENT_NAME, ALARM_METRICS, MACHINE_ENDS_METRIC, METER_NAME, PASS_METRICS, PASS_SPAN } from "./telemetry.ts";

const collector = await startOtlpCollector();
afterAll(async () => {
  vi.unstubAllEnvs();
  await collector.close();
});

/** This function lets the promises of the program run. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe("a service with an endpoint of OTLP", () => {
  it("exports the passes, the ends of the machines and the alarm to the endpoint, as OTLP JSON", async () => {
    // The exporters of OpenTelemetry read the endpoint from the environment of the process.
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", collector.endpoint);
    const env = {
      RUNNER_DISPATCH_GITHUB_TOKEN: GITHUB_TOKEN,
      RUNNER_DISPATCH_PROXMOX_TOKEN: PROXMOX_TOKEN,
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
    };
    const err: string[] = [];
    const io: CliIo = { env, readText: () => Promise.resolve(JSON.stringify(doc())), out: () => {}, err: (line) => err.push(line) };
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], address: () => null });
    const process = fakeProcess({ clock });
    let code: number | null = null;
    const ended = main(["program.json"], io, {
      github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
      proxmox: () => wireOf(pve.api),
      exists: () => Promise.resolve(false),
      clock,
      process,
      random: () => 0,
      suffix: countingSuffix(),
    }).then((exit) => {
      code = exit;
    });
    const advance = async (ms: number, step: number): Promise<void> => {
      for (let moved = 0; moved < ms && code === null; moved += step) {
        await clock.advance(step);
        pve.tick(step / 1000);
        await settle();
      }
    };
    await advance(1000, 100);
    world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [
      { labels: ["run-100-1"], duration: 4000 },
    ]);
    await advance(400_000, 1000);
    process.signal("SIGTERM");
    await advance(30_000, 100);
    await ended;

    expect([code, err]).toEqual([0, []]);
    expect(collector.unread("metrics")).toBe(0);
    expect([...(collector.names("metrics").get(METER_NAME) ?? [])]).toEqual(expect.arrayContaining([MACHINE_ENDS_METRIC, ALARM_METRICS["machines.unregistered"], PASS_METRICS.duration, PASS_METRICS.made, PASS_METRICS.machines]));
    expect([...(collector.names("traces").get(METER_NAME) ?? [])]).toContain(PASS_SPAN);
    expect([...(collector.names("traces").get("@mark1russell7/runner-dispatch") ?? [])]).toEqual(expect.arrayContaining(["runner_dispatch.machines", "runner_dispatch.make"]));
    expect([...(collector.names("logs").get(METER_NAME) ?? [])]).toEqual(expect.arrayContaining([ALARM_EVENT_NAME, "runner_dispatch.pass", "runner_dispatch.machine_measure"]));
  });
});
