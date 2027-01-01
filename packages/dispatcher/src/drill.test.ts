import { execFileSync } from "node:child_process";
import { context, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ProxmoxTransport } from "@mark1russell7/runner-dispatch/proxmox-client";
import { fakeProxmox, type FakeProxmox } from "@mark1russell7/runner-dispatch/testing";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { CommandResult } from "@procedures/shell/command";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { DRILL_CUTS, DRILL_METRIC, DRILL_SPAN, drillProvider, type DrillLimits, type DrillPorts, type DrillRecord } from "./drill.ts";
import { drillMain, parseDrillCommand, type DrillHost } from "./drill-cli.ts";
import { API_START, API_STOP, cleanNode, DRILL_TEMPLATE, NODE_URL, prepareNode, TASK_FOLDER, VM_FOLDER, templateFiles, type NodeFile, type NodePorts, type NodeStep } from "./drill-node.ts";
import { PROXMOX_TOKEN, PVE, wireOf } from "./fixtures.ts";


const LIMITS: DrillLimits = { operate: 60_000, remove: 60_000, quiet: 5_000, poll: 1_000 };
const SETTINGS = { url: PVE, pool: "runners", node: "guest", template: DRILL_TEMPLATE, limits: LIMITS };
const capture = captureTelemetry();
let unregister = (): void => {};
beforeEach(async () => {
  await capture.reset();
  unregister = capture.register();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});
afterEach(() => {
  context.disable();
  unregister();
});
afterAll(() => capture.shutdown());

/** This record is a fake node: its API, its clock and the count of the stops and starts of its API. */
interface Bench {
  readonly fake: FakeProxmox;
  readonly ports: DrillPorts;
  readonly calls: string[];
}

/** This function makes a fake node whose tasks go on while its API is down. One tick is one second of its clock. */
function bench(over: (inner: ProxmoxTransport<AbortSignal>) => ProxmoxTransport<AbortSignal> = (inner) => inner): Bench {
  const fake = fakeProxmox({ pool: "runners", templates: [{ vmid: DRILL_TEMPLATE, node: "guest" }], ticks: { clone: 2, start: 2, stop: 1, delete: 2, boot: 3 } });
  const tasks: string[] = [];
  const inner = wireOf(fake.api);
  // The node writes the id of each task that it starts.
  const wire = over(async (exchange, signal) => {
    const reply = await inner(exchange, signal);
    const id = /"(UPID:[^"]+)"/.exec(reply.body)?.[1];
    if (exchange.method !== "GET" && id !== undefined) tasks.push(id);
    return reply;
  });
  const calls: string[] = [];
  let up = true;
  let time = 0;
  let ticked = 0;
  return {
    fake,
    calls,
    ports: {
      token: PROXMOX_TOKEN,
      transport: (exchange, signal) => (up ? wire(exchange, signal) : Promise.reject(new Error("connect ECONNREFUSED"))),
      server: {
        stop: () => {
          calls.push("stop");
          up = false;
          return Promise.resolve();
        },
        start: () => {
          calls.push("start");
          up = true;
          return Promise.resolve();
        },
      },
      vmids: () => Promise.resolve(fake.vms().map((vm) => vm.vmid)),
      tasks: () => Promise.resolve([...tasks]),
      now: () => time,
      wait: (milliseconds) => {
        time += milliseconds;
        for (; ticked < Math.floor(time / 1_000); ticked += 1) fake.tick();
        return Promise.resolve();
      },
      signal: new AbortController().signal,
    },
  };
}

const cellOf = (record: DrillRecord, cut: string | null) => record.cells.find((cell) => cell.cut === cut);

describe("drillProvider", () => {
  it("makes, starts and removes a machine, and leaves no VM when the API stops in the middle of a request", async () => {
    const { fake, ports, calls } = bench();
    const record = await drillProvider(SETTINGS, ports);
    expect(record.cells.map(({ cut, ok, stopped, reached, left }) => ({ cut, ok, stopped, reached, left }))).toEqual([null, ...DRILL_CUTS].map((cut) => ({ cut, ok: true, stopped: cut !== null, reached: cut !== null, left: [] })));
    expect(record.ok).toBe(true);
    expect(record.cells.every((cell) => cell.seen.length > 0)).toBe(true);
    expect(calls).toEqual(["stop", "start", "stop", "start", "stop", "start"]);
    expect(fake.vms().map((vm) => vm.vmid)).toEqual([DRILL_TEMPLATE]);
    expect(JSON.stringify(record)).not.toContain(PROXMOX_TOKEN);
  });

  it("fails each cell that leaves a VM", async () => {
    const { ports } = bench((inner) => (exchange, signal) => (exchange.method === "DELETE" ? Promise.resolve({ status: 500, statusText: "no delete", body: '{"data":null}' }) : inner(exchange, signal)));
    const record = await drillProvider(SETTINGS, ports);
    expect(record.ok).toBe(false);
    const life = cellOf(record, null);
    expect(life).toMatchObject({ ok: false, removedMs: null });
    expect(life?.left).toHaveLength(1);
    expect(life?.problems.join(" ")).toContain("did not delete");
  });

  // The number is the place of the cut request among the same requests of the drill. The cells before it send the others.
  it.each([
    ["clone", "POST", /\/clone$/, 2],
    ["start", "POST", /\/status\/start$/, 2],
    ["delete", "DELETE", /\/qemu\/\d+$/, 4],
  ] as const)("fails the cell of the %s when its request did not reach the node", async (cut, method, path, place) => {
    let count = 0;
    const { ports } = bench((inner) => (exchange, signal) => {
      if (exchange.method === method && path.test(new URL(exchange.url).pathname) && ++count === place) return Promise.reject(new Error("connect ECONNREFUSED"));
      return inner(exchange, signal);
    });
    const record = await drillProvider(SETTINGS, ports);
    expect(record.cells.filter((cell) => !cell.ok).map((cell) => cell.cut)).toEqual([cut]);
    expect(cellOf(record, cut)).toMatchObject({ ended: true, stopped: true, reached: false, replied: false, left: [] });
  });

  it("fails the life when the machine does not operate", async () => {
    const { ports } = bench((inner) => (exchange, signal) => (exchange.url.endsWith("/agent/ping") ? Promise.resolve({ status: 500, statusText: "QEMU guest agent is not running", body: '{"data":null}' }) : inner(exchange, signal)));
    expect(cellOf(await drillProvider(SETTINGS, ports), null)).toMatchObject({ ok: false, operatingMs: null, left: [] });
  });

  it("starts the API again and keeps the record when a cell has an error", async () => {
    const { ports, calls } = bench();
    let reads = 0;
    const vmids = (): Promise<readonly number[]> => (calls.includes("stop") && ++reads === 1 ? Promise.reject(new Error("no folder")) : ports.vmids());
    const record = await drillProvider(SETTINGS, { ...ports, vmids });
    expect(calls).toEqual(["stop", "start"]);
    expect(record.ok).toBe(false);
    expect(record.cells.map(({ cut, ok, ended }) => [cut, ok, ended])).toEqual([[null, true, true], ["clone", false, false]]);
    expect(cellOf(record, "clone")?.problems).toContain("no folder");
  });

  it("starts the API again when the stop fails in the middle", async () => {
    const { ports, calls } = bench();
    const stop = (): Promise<void> => ports.server.stop().then(() => Promise.reject(new Error("The command systemctl stop failed")));
    const record = await drillProvider(SETTINGS, { ...ports, server: { ...ports.server, stop } });
    expect(calls).toEqual(["stop", "start", "stop", "start", "stop", "start"]);
    expect(record.cells.map((cell) => cell.ok)).toEqual([true, false, false, false]);
    expect(cellOf(record, "start")).toMatchObject({ stopped: false, left: [] });
  });

  it("gives each cell a span, and the status ERROR to a cell that is not good", async () => {
    await drillProvider(SETTINGS, bench().ports);
    const good = (await capture.spans()).filter((span) => span.name === DRILL_SPAN);
    expect(good.map((span) => span.attributes["runner_dispatch.drill.cut"])).toEqual(["none", ...DRILL_CUTS]);
    expect(good.every((span) => span.status.code !== SpanStatusCode.ERROR)).toBe(true);
    const points = (await capture.metricPoints()).filter((point) => point.name === DRILL_METRIC);
    expect(points.map((point) => point.attributes)).toEqual(["none", ...DRILL_CUTS].map((cut) => ({ "runner_dispatch.drill.cut": cut, "runner_dispatch.drill.ok": true })));
    await capture.reset();
    await drillProvider(SETTINGS, bench((inner) => (exchange, signal) => (exchange.method === "DELETE" ? Promise.reject(new Error("cut")) : inner(exchange, signal))).ports);
    const [life] = (await capture.spans()).filter((span) => span.name === DRILL_SPAN);
    expect(life?.status.code).toBe(SpanStatusCode.ERROR);
    expect(life?.attributes).toMatchObject({ "error.type": "machine-left", "runner_dispatch.drill.left": 1 });
  });
});

const FACTS = { release: "7.0.1-1-pve", folder: "/tmp/drill" };
const SECRET = "0123-secret-of-the-drill";
const done = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", success: true, duration: 1 });

/** This function makes the ports of a node that keeps each command and each file. */
function nodeOf(vms: readonly string[] = [], answer: (line: string) => CommandResult | undefined = () => undefined) {
  const lines: string[] = [];
  const files: NodeFile[] = [];
  const ports: NodePorts = {
    run: (command, { args = [] }) => {
      const line = [command, ...args].join(" ");
      lines.push(line);
      return Promise.resolve(answer(line) ?? done(line.includes("token add") ? JSON.stringify({ "full-tokenid": "root@pam!drill", value: SECRET }) : ""));
    },
    list: (folder) => Promise.resolve(folder.endsWith("/package") ? ["qemu-guest-agent_1_amd64.deb"] : vms),
    write: (file) => {
      files.push(file);
      return Promise.resolve();
    },
    folder: () => Promise.resolve(),
    signal: new AbortController().signal,
  };
  return { lines, files, ports };
}

describe("prepareNode", () => {
  it("makes the template with a guest agent, the pool and the token", async () => {
    const { lines, files, ports } = nodeOf();
    expect(await prepareNode(FACTS, ports, [])).toBe(`root@pam!drill=${SECRET}`);
    expect(lines.map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual([
      ...["apt-get update", "apt-get download", "dpkg-deb -x", "mkinitramfs -d", "pvesm set", "pveum pool", "qm create", "qm template", "pveum user"],
    ]);
    const create = lines.find((line) => line.startsWith("qm create"));
    for (const part of ["--agent enabled=1", "--kvm 0", "format=qcow2", "-kernel /boot/vmlinuz-7.0.1-1-pve -initrd /tmp/drill/initrd.img"]) expect(create).toContain(part);
    expect(files).toEqual(templateFiles(FACTS));
  });

  it("gives the commands that take each completed part away, the last one first", async () => {
    const undo: NodeStep[] = [];
    await prepareNode(FACTS, nodeOf().ports, undo);
    const { lines, ports } = nodeOf([], (line) => (line.startsWith("pveum user token remove") ? { ...done(), exitCode: 1, success: false, stderr: "no token" } : undefined));
    expect(await cleanNode(undo, ports)).toEqual(["The command pveum user failed with the exit code 1. no token"]);
    expect(lines).toEqual(["pveum user token remove root@pam drill", `qm destroy ${DRILL_TEMPLATE} --purge`, "pveum pool delete runners"]);

    // A pool that was there before the drill stays.
    const failed: NodeStep[] = [];
    await expect(prepareNode(FACTS, nodeOf([], (line) => (line.startsWith("pveum pool add") ? { ...done(), exitCode: 1, success: false } : undefined)).ports, failed)).rejects.toThrow("pveum pool failed");
    expect(failed).toEqual([]);
  });

  it("has scripts that the shell can read", () => {
    const scripts = templateFiles(FACTS).filter((file) => file.content.startsWith("#!/bin/sh"));
    expect(scripts).toHaveLength(2);
    for (const script of scripts) {
      expect(script.mode).toBe(0o755);
      execFileSync("sh", ["-n"], { input: script.content });
    }
  });

  it("refuses a node that has a VM, and does no command", async () => {
    const { lines, ports } = nodeOf(["101.conf", "notes.txt"]);
    await expect(prepareNode(FACTS, ports, [])).rejects.toThrow("The node has the VMs 101.");
    expect(lines).toEqual([]);
  });

  it("goes on after a failed update, and tells the problem of each other command", async () => {
    const fail = (stderr: string): CommandResult => ({ ...done(), exitCode: 100, success: false, stderr });
    expect(await prepareNode(FACTS, nodeOf([], (line) => (line === "apt-get update" ? fail("401") : undefined)).ports, [])).toContain(SECRET);
    await expect(prepareNode(FACTS, nodeOf([], (line) => (line.startsWith("qm create") ? fail("no storage") : undefined)).ports, [])).rejects.toThrow("The command qm create failed with the exit code 100. no storage");
  });

  it("does not show the output of the token command", async () => {
    const failed: CommandResult = { ...done(SECRET), exitCode: 1, success: false, stderr: SECRET };
    const problem = await prepareNode(FACTS, nodeOf([], (line) => (line.includes("token add") ? failed : undefined)).ports, []).catch((error: unknown) => String(error));
    expect(problem).toContain("pveum user failed");
    expect(problem).not.toContain(SECRET);
    await expect(prepareNode(FACTS, nodeOf([], (line) => (line.includes("token add") ? done("no json") : undefined)).ports, [])).rejects.toThrow("The command pveum gave no token.");
  });
});

describe("drillMain", () => {
  /** This function makes a host whose commands change a fake node. */
  function hostOf(api: Bench): { readonly host: DrillHost; readonly lines: string[] } {
    const same = (line: string, steps: readonly NodeStep[]): boolean => steps.some((step) => line === [step.command, ...step.args].join(" ") && step.canFail !== true);
    const node = nodeOf([], (line) => {
      if (same(line, API_STOP)) void api.ports.server.stop();
      if (same(line, API_START)) void api.ports.server.start();
      return undefined;
    });
    let prepared = false;
    const ports: NodePorts = {
      ...node.ports,
      list: async (folder) => {
        if (folder.endsWith("/package")) return ["agent.deb"];
        if (folder === TASK_FOLDER) return ["A", "active"];
        if (folder === `${TASK_FOLDER}/A`) return api.ports.tasks();
        expect(folder).toBe(VM_FOLDER);
        const names = prepared ? (await api.ports.vmids()).map((vmid) => `${String(vmid)}.conf`) : [];
        prepared = true;
        return names;
      },
    };
    const transport: DrillPorts["transport"] = (exchange, signal) => {
      expect(exchange.headers["authorization"]).toBe(`PVEAPIToken=root@pam!drill=${SECRET}`);
      return api.ports.transport({ ...exchange, url: exchange.url.replace(NODE_URL, PVE), headers: { ...exchange.headers, authorization: `PVEAPIToken=${PROXMOX_TOKEN}` } }, signal);
    };
    return { lines: node.lines, host: { facts: FACTS, node: "guest", ports, transport, limits: LIMITS, now: api.ports.now, wait: api.ports.wait } };
  }

  function ioOf() {
    const lines: string[] = [];
    const files = new Map<string, string>();
    return { lines, files, io: { out: (line: string) => void lines.push(line), err: (line: string) => void lines.push(line), writeText: (path: string, content: string) => Promise.resolve(void files.set(path, content)) } };
  }

  it("writes the record with no token, and gives 0 for a good drill", async () => {
    const { host, lines } = hostOf(bench());
    const { io, files, lines: printed } = ioOf();
    expect(await drillMain(["--this-node", "--out", "/out/drill.json"], io, host)).toBe(0);
    expect(JSON.parse(files.get("/out/drill.json") ?? "")).toMatchObject({ format: "proxmox-drill/1", ok: true });
    expect(lines.filter((line) => line.startsWith("systemctl kill"))).toHaveLength(DRILL_CUTS.length);
    expect(printed).toContain("ok   API stops in the clone: no VM stays behind");
    expect([...files.values(), ...printed].join("\n")).not.toContain(SECRET);
  });

  it("takes the token, the template and the pool away at the end, also after a failure of the preparation", async () => {
    const ends = ["pveum user token remove root@pam drill", `qm destroy ${DRILL_TEMPLATE} --purge`, "pveum pool delete runners"];
    const { host, lines } = hostOf(bench());
    await drillMain(["--this-node"], ioOf().io, host);
    expect(lines.slice(-3)).toEqual(ends);

    const other = nodeOf([], (line) => (line.startsWith("qm template") ? { ...done(), exitCode: 1, success: false, stderr: "no disk" } : undefined));
    const { io, lines: printed } = ioOf();
    expect(await drillMain(["--this-node"], io, { ...host, ports: other.ports })).toBe(1);
    expect(other.lines.slice(-2)).toEqual(ends.slice(1));
    expect(printed.join("\n")).toContain("The command qm template failed with the exit code 1. no disk");
  });

  it("writes the record to stdout when it cannot write the file", async () => {
    const { host } = hostOf(bench());
    const { io, lines } = ioOf();
    expect(await drillMain(["--this-node", "--out", "/none/drill.json"], { ...io, writeText: () => Promise.reject(new Error("ENOENT")) }, host)).toBe(1);
    expect(lines.join("\n")).toContain("The command cannot write the file /none/drill.json: ENOENT");
    expect(lines.some((line) => line.includes('"format": "proxmox-drill/1"'))).toBe(true);
  });

  it("gives 1 when a VM stays behind", async () => {
    const { host } = hostOf(bench((inner) => (exchange, signal) => (exchange.method === "DELETE" ? Promise.reject(new Error("cut")) : inner(exchange, signal))));
    const { io, lines } = ioOf();
    expect(await drillMain(["--this-node"], io, host)).toBe(1);
    expect(lines.some((line) => /^FAIL life: the VMs \d+ stay behind$/.test(line))).toBe(true);
  });

  it("does nothing without the option --this-node", async () => {
    const { host, lines } = hostOf(bench());
    const { io } = ioOf();
    expect(await drillMain([], io, host)).toBe(2);
    expect(await drillMain(["--help"], io, host)).toBe(0);
    expect(lines).toEqual([]);
  });

  it("reads its options", () => {
    expect(parseDrillCommand(["--this-node", "--out", "a.json"])).toEqual({ kind: "drill", out: "a.json" });
    expect(parseDrillCommand(["--this-node", "--out"])).toMatchObject({ kind: "usage" });
    expect(parseDrillCommand(["--this-node", "extra"])).toMatchObject({ kind: "usage" });
  });
});
