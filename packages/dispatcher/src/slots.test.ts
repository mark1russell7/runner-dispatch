import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { createDispatcher, SLOT_GRANT_FORMAT } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { fakeClock } from "@mark1russell7/service/testing";
import type { ObservableCallback } from "@opentelemetry/api";
import { callerOf } from "@procedures/client";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodePorts } from "./cli.ts";
import { doc, REPO, SECRETS, wireOf } from "./fixtures.ts";
import { dispatcherModule, STATUS_PATH } from "./procedures.ts";
import { parseProgram, prepareProgram, type LogLine } from "./program.ts";
import { SLOT_EVENT_NAME, SLOT_METRICS, SLOT_READ_ATTRIBUTE, slotMetrics, type DispatchMeter } from "./telemetry.ts";

const capture = captureTelemetry();
let folder = "";
let unregister = (): void => {};
beforeEach(async () => {
  await capture.reset();
  unregister = capture.register();
  folder = await mkdtemp(join(tmpdir(), "rd-slots-"));
});
afterEach(async () => {
  unregister();
  await rm(folder, { recursive: true, force: true });
});
afterAll(() => capture.shutdown());

/** This function prepares a program that reads its grant from a real file, on a fake Proxmox VE with three queued jobs. */
const start = async () => {
  const file = join(folder, "slots.json");
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  world.addRun(
    { repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" },
    Array.from({ length: 3 }, () => ({ labels: ["run-100-1"], duration: 4000 })),
  );
  const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
  const lines: LogLine[] = [];
  const read = parseProgram(doc({ slots: { file } }));
  if (!read.ok) throw new Error(read.problems.join(" "));
  const wire = wireOf(pve.api);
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
  const dispatcher = createDispatcher<AbortSignal>({ ...parts, now: () => clock.now(), suffix: countingSuffix() });
  const pass = async (): Promise<void> => {
    parts.onReport(await dispatcher.pass(new AbortController().signal));
    await clock.advance(1000);
    pve.tick(1);
  };
  const write = (seq: number, slots: number): Promise<void> => writeFile(file, JSON.stringify({ format: SLOT_GRANT_FORMAT, epoch: 1, seq, slots }));
  return { file, dispatcher, lines, pass, write };
};

describe("a program with the field slots", () => {
  it("follows the file, and shows each change in the status, the metrics, the events and the log", async () => {
    const at = await start();
    await at.pass();
    await at.pass();
    expect(at.dispatcher.state().lives).toEqual([]);
    await at.write(1, 1);
    await at.pass();
    expect(at.dispatcher.state().lives).toHaveLength(1);
    await at.write(2, 0);
    await at.pass();
    await writeFile(at.file, "{ half");
    await at.pass();

    const status = await callerOf(dispatcherModule(at.dispatcher))([...STATUS_PATH], {});
    expect(status).toMatchObject({ slots: { grant: { epoch: 1, seq: 2, slots: 0 }, used: 1 }, queue: [{ reason: "slots", held: false, jobs: 2 }] });

    const points = await capture.metricPoints();
    const reads = (name: string) => points.filter((point) => point.name === name).map((point) => point.attributes[SLOT_READ_ATTRIBUTE]);
    expect(reads(SLOT_METRICS.granted)).toEqual([undefined]);
    expect(reads(SLOT_METRICS.used)).toEqual([undefined]);
    expect(reads(SLOT_METRICS.reads)).toEqual(["silent", "new"]);
    const events = (await capture.logRecords()).filter((record) => record.eventName === SLOT_EVENT_NAME);
    expect(events.map((record) => [record.severityText, record.attributes[SLOT_READ_ATTRIBUTE], record.attributes["runner_dispatch.slot.count"]])).toEqual([
      ["WARN", "silent", undefined],
      ["INFO", "new", 1],
      ["INFO", "new", 0],
      ["WARN", "silent", 0],
    ]);
    // The log has a silence one time, not at each pass.
    const logged = at.lines.flatMap((line) => (line.event === "pass" ? [line.report.slots?.read] : []));
    expect(logged).toEqual(["silent", "new", "new", "silent"]);
  });

  it("gives the granted slots and the used slots to the gauges, and no used slots before a list of the provider", () => {
    const callbacks = new Map<string, ObservableCallback>();
    const counts: unknown[] = [];
    const meter = {
      createCounter: () => ({ add: (value: number, attributes: unknown) => counts.push([value, attributes]) }),
      createObservableGauge: (name: string) => ({ addCallback: (callback: ObservableCallback) => callbacks.set(name, callback) }),
    } as unknown as DispatchMeter;
    const gauges = (): unknown[] => {
      const values: unknown[] = [];
      for (const [name, callback] of callbacks) void callback({ observe: (value) => values.push([name, value]) });
      return values;
    };
    const recorder = slotMetrics("rd", meter);
    expect(gauges()).toEqual([]);
    recorder.record({ grant: null, read: "silent", used: null, error: "silent" });
    expect(gauges()).toEqual([[SLOT_METRICS.granted, 0]]);
    recorder.record({ grant: { epoch: 1, seq: 1, slots: 3 }, read: "new", used: 2, error: null });
    expect(gauges()).toEqual([
      [SLOT_METRICS.granted, 3],
      [SLOT_METRICS.used, 2],
    ]);
    expect(counts).toEqual([
      [1, { [SLOT_READ_ATTRIBUTE]: "silent" }],
      [1, { [SLOT_READ_ATTRIBUTE]: "new" }],
    ]);
  });

  it("refuses a field that is not an object with an absolute path", () => {
    const problemsOf = (slots: unknown): readonly string[] => {
      const read = parseProgram(doc({ slots }));
      return read.ok ? [] : read.problems;
    };
    expect(problemsOf(7)).toEqual(["The field slots is not an object."]);
    expect(problemsOf({ file: "slots.json", url: 1 })).toEqual(['The field slots has the unknown field "url".', "The field slots.file is not an absolute path."]);
    expect(problemsOf(null)).toEqual([]);
  });
});
