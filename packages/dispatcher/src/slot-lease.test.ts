import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faultPlanOf, type Fault } from "@mark1russell7/rigor-chaos";
import { startFaultProxy } from "@mark1russell7/rigor-proxy";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { LeaseReport } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { fakeClock } from "@mark1russell7/service/testing";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodePorts } from "./cli.ts";
import { doc, REPO, SECRETS, wireOf } from "./fixtures.ts";
import { dispatcherFor } from "./index.ts";
import { parseProgram, prepareProgram, readSecrets, type LogLine } from "./program.ts";
import { BOX_TOKEN, SLOT_MB, startSlotHost, type SlotHostFake } from "./slot-host-fake.ts";
import { isLeaseUrl, LEASE_EVENT_NAME, LEASE_FORMAT, LEASE_METRICS, LEASE_VERDICT_ATTRIBUTE, readLease, sendLeaseReport, slotLease, type LeaseCall } from "./slot-lease.ts";

const capture = captureTelemetry();
const closers: (() => Promise<unknown>)[] = [];
let folder = "";
let unregister = (): void => {};
beforeEach(async () => {
  await capture.reset();
  unregister = capture.register();
  folder = await mkdtemp(join(tmpdir(), "rd-lease-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  unregister();
  await rm(folder, { recursive: true, force: true });
});
afterAll(() => capture.shutdown());

const hostOf = async (memory: number, boxes: Readonly<Record<string, number>>): Promise<SlotHostFake> => {
  const host = await startSlotHost(memory, boxes);
  closers.push(() => host.close());
  return host;
};

/** This function gives the URL of a faulty link to the host. The requests use one connection, one frame for each, until a fault ends it. */
const linkTo = async (port: number, faults: readonly Fault[]): Promise<string> => {
  const proxy = await startFaultProxy({ target: { host: "127.0.0.1", port }, plan: faultPlanOf([...faults]), protocol: "http" });
  closers.push(() => proxy.close());
  return `http://127.0.0.1:${proxy.port}/api`;
};

/** This function gives the verdicts in the counter of the reports. */
const verdicts = async (points?: Awaited<ReturnType<typeof capture.metricPoints>>) => (points ?? (await capture.metricPoints())).filter((point) => point.name === LEASE_METRICS.reports).map((point) => point.attributes[LEASE_VERDICT_ATTRIBUTE]);

/** This function makes a fake Proxmox VE with queued jobs. A dispatcher that starts again finds its machines there. */
const rack = (url: string, jobs = 4) => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  world.addRun(
    { repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" },
    Array.from({ length: jobs }, () => ({ labels: ["run-100-1"], duration: 4000 })),
  );
  const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
  const machines = () => pve.vms().filter((vm) => vm.vmid !== 9000);
  const suffix = countingSuffix();
  const settings = { format: "dispatch-settings/1", prefix: "rd", capacity: 4, sizes: ["small"], standard: "small" };
  const start = async (at: string = url) => {
    const lines: LogLine[] = [];
    const read = parseProgram(doc({ settings, slots: { lease: { url: at, box: "rd", slotMb: SLOT_MB, state: join(folder, "lease.json") } } }));
    if (!read.ok) throw new Error(read.problems.join(" "));
    const wire = wireOf(pve.api);
    const ports = nodePorts(() => {}, {
      github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
      proxmox: () => wire,
      exists: () => Promise.resolve(false),
      log: (line) => lines.push(line),
      clock,
    });
    const prepared = await prepareProgram(read.value, { ...SECRETS, slots: BOX_TOKEN }, ports);
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const { parts } = prepared.value;
    const dispatcher = dispatcherFor({ ...parts, clock, suffix });
    const pass = async () => {
      const report = await dispatcher.pass(new AbortController().signal);
      parts.onReport(report);
      await clock.advance(1000);
      pve.tick(1);
      return report;
    };
    return { dispatcher, lines, pass };
  };
  return { pve, machines, start };
};

describe("the lab of a host that takes a slot back", () => {
  it("starts no VM in a slot that the dispatcher gave back, with lost messages and a restart", async () => {
    const memory = 4;
    const host = await hostOf(memory, { rd: 3, other: 1 });
    const { pve, machines, start } = rack(host.url);
    /** The other box starts its work at once when the host gives it the slot. */
    let other = 1;
    const check = (): void => {
      expect(machines().length).toBeLessThanOrEqual(host.counted("rd"));
      expect(machines().length + other).toBeLessThanOrEqual(memory);
    };
    let program = await start();
    await program.pass();
    await program.pass();
    await program.pass();
    expect(machines()).toHaveLength(3);
    check();

    // The host wants one slot less. The three jobs still operate, thus the slot is not free.
    expect(host.limit("rd", 2)).toBe(true);
    const less = await program.pass();
    expect(less.slots).toMatchObject({ read: "new", grant: { slots: 2 }, used: 3 });
    expect(host.counted("rd")).toBe(3);
    expect(host.limit("other", 2)).toBe(false);

    // One VM ends. The dispatcher starts again in a silence of the host, and it must know the smaller limit.
    program = await start(await linkTo(host.port, [0, 1].map((connection) => ({ connection, direction: "up", at: { frame: 0 }, kind: "reset" }) as const)));
    const [first] = machines();
    pve.powerOff(first?.vmid ?? 0);
    const after = await program.pass();
    expect(await verdicts()).not.toContain("silent");
    expect(after.slots).toMatchObject({ grant: { slots: 2 }, used: 3 });
    for (let pass = 0; pass < 20; pass++) {
      await program.pass();
      if (pass < 2) expect(host.counted("rd")).toBe(3);
      if (other === 1 && host.limit("other", 2)) other = 2;
      check();
    }
    expect(other).toBe(2);
    expect(await verdicts()).toContain("silent");
    // The queue has more jobs than slots at each pass. The dispatcher uses its two slots and no more.
    expect(machines()).toHaveLength(2);
    expect(program.dispatcher.status()).toMatchObject({ slots: { grant: { slots: 2 }, used: 2 } });
  });

  it("keeps its slots and takes no more while the host is silent", async () => {
    const host = await hostOf(4, { rd: 1 });
    const { machines, start } = rack(host.url);
    // The first pass does not know its machines and sends nothing. The second pass has two calls. Each later call loses its connection.
    const program = await start(await linkTo(host.port, Array.from({ length: 10 }, (_, index) => ({ connection: index, direction: "up", at: { frame: index === 0 ? 2 : 0 }, kind: "reset" }) as const)));
    await program.pass();
    await program.pass();
    expect(host.limit("rd", 4)).toBe(true);
    for (let pass = 0; pass < 5; pass++) expect((await program.pass()).slots).toMatchObject({ read: "silent", grant: { slots: 1 } });
    expect(machines()).toHaveLength(1);
  });

  it("applies an order also when only the answer to its report is lost", async () => {
    const host = await hostOf(2, { rd: 1, other: 1 });
    let lose = false;
    const call: LeaseCall = async (settings, ...rest) => {
      const answer = await sendLeaseReport(settings, ...rest);
      if (lose && host.counted("rd") === 0) throw new Error("The answer is lost.");
      return answer;
    };
    const read = slotLease({ url: host.url, box: "rd", slotMb: SLOT_MB, state: join(folder, "lease.json") }, { token: BOX_TOKEN, timeout: 5000, call });
    const { signal } = new AbortController();
    expect(await read(signal, 0)).toMatchObject({ slots: 1 });
    host.limit("rd", 0);
    lose = true;
    // The host uses the slot again from this time. Thus the dispatcher must not use it, and the error is not the result.
    expect(await read(signal, 0)).toMatchObject({ slots: 0 });
    expect(host.limit("other", 2)).toBe(true);
    await expect(read(signal, 0)).rejects.toThrow("The answer is lost.");
  });

  it("follows a host with a new store and smaller numbers", async () => {
    const host = await hostOf(4, { rd: 3 });
    const { start } = rack(host.url);
    const program = await start();
    host.limit("rd", 2);
    await program.pass();
    host.restore("store-2");
    host.limit("rd", 1);
    expect((await program.pass()).slots).toMatchObject({ read: "new", grant: { slots: 1 } });
  });
});

describe("the telemetry of the lease", () => {
  it("has a span and a verdict for each report, the three amounts of memory, and an event for each order", async () => {
    const host = await hostOf(4, { rd: 2 });
    const { start } = rack(host.url);
    const program = await start();
    await program.pass();
    await program.pass();
    const points = await capture.metricPoints();
    expect([...new Set(await verdicts(points))].sort()).toEqual(["attached", "settled"]);
    expect(new Set(points.filter((point) => point.name === LEASE_METRICS.memory).map((point) => point.attributes["runner_dispatch.slot.lease.value"]))).toEqual(new Set(["target", "limit", "held"]));
    expect(points.some((point) => point.name === LEASE_METRICS.duration)).toBe(true);
    expect((await capture.spans()).filter((span) => span.name.includes("boxReport")).length).toBeGreaterThanOrEqual(host.reports.length);
    const events = (await capture.logRecords()).filter((record) => record.eventName === LEASE_EVENT_NAME);
    expect(events.map((record) => [record.severityText, record.attributes["runner_dispatch.slot.count"]])).toEqual([
      ["INFO", undefined],
      ["INFO", 2],
    ]);
    expect(JSON.stringify([program.lines, events.map(({ body, attributes }) => [body, attributes]), (await capture.spans()).map(({ name, attributes, events: marks }) => [name, attributes, marks])])).not.toContain(BOX_TOKEN);
  });

  it("tells a refusal of the host one time, and keeps the slots", async () => {
    const host = await hostOf(4, { other: 1 });
    const { machines, start } = rack(host.url);
    const program = await start();
    await program.pass();
    expect((await program.pass()).slots).toMatchObject({ grant: { slots: 0 } });
    expect((await program.pass()).slots).toMatchObject({ read: "silent", error: expect.stringContaining("The host has no share for this box.") });
    expect(machines()).toHaveLength(0);
    const events = (await capture.logRecords()).filter((record) => record.eventName === LEASE_EVENT_NAME && record.severityText === "WARN");
    expect(events.map((record) => record.body)).toEqual(["The host has no share for this box."]);
  });
});

describe("the reader of a lease", () => {
  const settled: LeaseCall = () => Promise.resolve({ verdict: "settled", order: null });
  const at = (call: LeaseCall, sent: LeaseReport[] = []) =>
    slotLease({ url: "https://host.example", box: "rd", slotMb: SLOT_MB, state: join(folder, "lease.json") }, { token: BOX_TOKEN, timeout: 1000, attach: () => "life-1", call: (settings, token, report, ...rest) => (sent.push(report), call(settings, token, report, ...rest)) });
  const { signal } = new AbortController();

  it("sends no report before it knows the count of the machines", async () => {
    const sent: LeaseReport[] = [];
    const read = at(settled, sent);
    await expect(read(signal, null)).rejects.toThrow("does not know the count");
    expect(sent).toEqual([]);
    expect(await read(signal, 2)).toMatchObject({ slots: 2 });
    expect(sent).toMatchObject([{ kind: "attach", limitMb: 2 * SLOT_MB, heldMb: 2 * SLOT_MB }]);
  });

  it("writes the state for its owner only, and sends no report of an order that it could not write", async () => {
    await at(settled)(signal, 1);
    const file = join(folder, "lease.json");
    expect((await stat(file)).mode & 0o077).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ format: LEASE_FORMAT, box: "rd", attach: "life-1" });
    const sent: LeaseReport[] = [];
    const order = { box: "rd", attach: "life-1", number: { epoch: 1, seq: 1 }, limitMb: 0 };
    const read = at(async () => {
      await rm(folder, { recursive: true, force: true });
      await writeFile(folder, "");
      return { verdict: "attached", order };
    }, sent);
    expect(await read(signal, 1)).toMatchObject({ slots: 1 });
    expect(sent).toHaveLength(1);
  });

  it("starts a new life for a state of a different box or a file with no state", async () => {
    const good = { format: LEASE_FORMAT, box: "rd", attach: "life-0", number: null, pastStores: [], targetMb: 1, limitMb: 1, orders: 0 };
    expect(readLease(JSON.stringify(good), "rd")).toMatchObject({ attach: "life-0" });
    for (const [text, box] of [["{ half", "rd"], [JSON.stringify(good), "other"], [JSON.stringify({ ...good, orders: -1 }), "rd"], [JSON.stringify({ ...good, more: 1 }), "rd"]] as const) expect(readLease(text, box)).toBeNull();
    await writeFile(join(folder, "lease.json"), "{ half");
    const sent: LeaseReport[] = [];
    await at(settled, sent)(signal, 0);
    expect(sent[0]?.attach).toBe("life-1");
  });

  it("refuses an answer with a wrong shape", async () => {
    const read = at(() => Promise.resolve({ verdict: "grow" }));
    await read(signal, 0);
    await expect(read(signal, 0)).rejects.toThrow();
  });
});

describe("the field slots.lease of a program", () => {
  const lease = { url: "http://100.64.0.7:4731/api/", box: "rd", slotMb: 4096, state: "/var/lib/rd/lease.json" };
  const problemsOf = (slots: unknown): readonly string[] => {
    const read = parseProgram(doc({ slots }));
    return read.ok ? [] : read.problems;
  };

  it("reads a lease, and refuses each bad field", () => {
    const read = parseProgram(doc({ slots: { lease } }));
    expect(read.ok && read.value.slots).toEqual({ lease: { ...lease, url: "http://100.64.0.7:4731/api" } });
    expect(problemsOf({ lease: 7 })).toEqual(["The field slots.lease is not an object."]);
    expect(problemsOf({ file: "/run/slots.json", lease })).toEqual(["The field slots has a file and a lease. Give one of the two."]);
    expect(problemsOf({ lease: { url: "http://host.example", box: "", slotMb: 0.5, state: "lease.json", token: "x" } })).toEqual([
      'The field slots.lease has the unknown field "token".',
      expect.stringContaining("slots.lease.url"),
      expect.stringContaining("slots.lease.box"),
      expect.stringContaining("slots.lease.slotMb"),
      expect.stringContaining("slots.lease.state"),
      expect.stringContaining("The size small"),
    ]);
  });

  it("refuses a slot with less memory than a machine", () => {
    expect(problemsOf({ lease: { ...lease, slotMb: 2048 } })).toEqual(["The size small has 4096 MiB, more than the field slots.lease.slotMb (2048)."]);
  });

  it("sends the token only over https or to a private address", () => {
    expect(["https://host.example/api", "http://127.0.0.1:1", "http://100.64.0.1", "http://10.1.2.3/api", "http://[fd7a::1]:80"].map(isLeaseUrl)).toEqual([true, true, true, true, true]);
    expect(["http://host.example", "http://8.8.8.8", "http://100.128.0.1", "https://user@host.example", "ftp://10.0.0.1", 7].map(isLeaseUrl)).toEqual([false, false, false, false, false, false]);
  });

  it("needs the token of its box in the environment", async () => {
    const env = { RUNNER_DISPATCH_GITHUB_TOKEN: SECRETS.github ?? "", RUNNER_DISPATCH_PROXMOX_TOKEN: SECRETS.proxmox ?? "" };
    const needs = { proxmox: true, slots: true };
    expect(readSecrets(env, needs)).toEqual({ ok: false, problems: ["The variable RUNNER_DISPATCH_SLOTS_TOKEN is not set."] });
    expect(readSecrets({ ...env, RUNNER_DISPATCH_SLOTS_TOKEN: "short" }, needs)).toMatchObject({ ok: false });
    expect(readSecrets({ ...env, RUNNER_DISPATCH_SLOTS_TOKEN: BOX_TOKEN }, needs)).toMatchObject({ ok: true, value: { slots: BOX_TOKEN } });
    const read = parseProgram(doc({ slots: { lease } }));
    if (!read.ok) throw new Error(read.problems.join(" "));
    expect(await prepareProgram(read.value, SECRETS, nodePorts(() => {}))).toEqual({ ok: false, problems: ["The variable RUNNER_DISPATCH_SLOTS_TOKEN is not set."] });
  });
});
