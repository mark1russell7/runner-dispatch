import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkSettingsDocument, parseCheckSettings, type CheckSettings } from "./check.ts";
import type { TrustRules } from "./policy.ts";
import type { MachineProvider, MachineStatus, ProviderMachine, StopSignal } from "./ports.ts";
import {
  createProxmoxProvider,
  DELIVERED_TAG,
  FILE_WRITE_LIMIT,
  guestMemoryMb,
  MACHINE_DESCRIPTION_FORMAT,
  MACHINE_FILES,
  MEMINFO_FILE,
  machineDescription,
  machineMac,
  macPrefixProblem,
  parseMachineDescription,
  type ProxmoxProviderOptions,
  type ProxmoxRequest,
  type VmidRange,
  withMac,
} from "./proxmox.ts";
import type { MachineRecord } from "./records.ts";
import { fakeProxmox, type FakeProxmox, type FakeProxmoxOptions, type FakeTaskKind, type FakeVm } from "./testing.ts";

const POOL = "runners";
const NODE = "pve1";
const TEMPLATE = 9000;
const FOREIGN = 500;
const OUTSIDE = 600;
const SIGNAL: StopSignal = { aborted: false };
const RULES: TrustRules = { repositories: ["octo/app"], events: ["push"], actors: ["octo"] };
const SECRET = "jit-configuration-SECRET-7f3a";

const record = (name: string, runId = 42): MachineRecord => ({ name, size: "small", repository: "octo/app", runId, runAttempt: 1 });
const settingsOf = (machine: MachineRecord): CheckSettings => ({
  rules: RULES,
  run: { repository: machine.repository, runId: machine.runId, runAttempt: machine.runAttempt },
});

interface Setup {
  readonly fake: FakeProxmox;
  readonly provider: MachineProvider;
  readonly problems: string[];
}

interface SetupOptions {
  readonly ticks?: FakeProxmoxOptions["ticks"];
  readonly agent?: boolean;
  readonly templateTags?: readonly string[];
  readonly address?: FakeProxmoxOptions["address"];
}

function setup(options: SetupOptions = {}): Setup {
  const fake = fakeProxmox({
    pool: POOL,
    templates: [{ vmid: TEMPLATE, node: NODE, agent: options.agent ?? true, tags: options.templateTags ?? [] }],
    ...(options.ticks === undefined ? {} : { ticks: options.ticks }),
    ...(options.address === undefined ? {} : { address: options.address }),
  });
  return { fake, ...providerOn(fake) };
}

function providerOn(fake: FakeProxmox, vmids?: VmidRange, macPrefix?: string): { provider: MachineProvider; problems: string[] } {
  const problems: string[] = [];
  const provider = createProxmoxProvider({
    api: fake.api,
    pool: POOL,
    sizes: { small: { node: NODE, template: TEMPLATE, cores: 2, memory: 2048 } },
    ...(vmids === undefined ? {} : { vmids }),
    ...(macPrefix === undefined ? {} : { macPrefix }),
    problem: (text) => problems.push(text),
  });
  return { provider, problems };
}

const make = (s: Setup, machine: MachineRecord, configuration = SECRET): Promise<void> =>
  s.provider.make({ machine, configuration, check: settingsOf(machine) }, SIGNAL);

async function statuses(s: Setup): Promise<Record<string, MachineStatus>> {
  const listed = await s.provider.machines(SIGNAL);
  return Object.fromEntries(listed.map((each) => [each.machine.name, each.status]));
}

/** This function lists and ticks until the machine has the status. It gives the count of the lists. */
async function until(s: Setup, name: string, wanted: MachineStatus | "absent", lists = 30): Promise<number> {
  for (let list = 1; list <= lists; list += 1) {
    const status = (await statuses(s))[name] ?? "absent";
    if (status === wanted) return list;
    s.fake.tick();
  }
  throw new Error(`The machine ${name} did not get the status ${wanted} in ${lists} lists.`);
}

const vmNamed = (fake: FakeProxmox, name: string): FakeVm | undefined => fake.vms().find((vm) => vm.name === name && !vm.template);
const changes = (requests: readonly ProxmoxRequest[]): ProxmoxRequest[] => requests.filter((request) => request.method !== "GET");
const vmidOfPath = (path: string): number | null => {
  const match = /^\/nodes\/[^/]+\/qemu\/(\d+)(?:\/|$)/.exec(path);
  return match === null ? null : Number(match[1]);
};
const carries = (request: ProxmoxRequest, secret: string): boolean =>
  Object.values(request.parameters).some((value) => String(value).includes(secret)) || request.path.includes(secret);

const NAME = "rd-42-1-0000abcd";

describe("machineDescription and parseMachineDescription", () => {
  const machine = record(NAME);

  it("write the record as JSON with the format id, and read it back, also with a line end", () => {
    const text = machineDescription(machine);
    expect(JSON.parse(text)).toEqual({ format: MACHINE_DESCRIPTION_FORMAT, ...machine });
    expect(parseMachineDescription(text)).toEqual(machine);
    expect(parseMachineDescription(`${text}\n`)).toEqual(machine);
  });

  it("read back each valid record", async () => {
    const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,40}[a-z0-9]$/);
    const id = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });
    await fc.assert(
      fc.property(name, id, id, (each, runId, runAttempt) => {
        const value: MachineRecord = { name: each, size: "small", repository: "octo/app", runId, runAttempt };
        expect(parseMachineDescription(machineDescription(value))).toEqual(value);
      }),
    );
  });

  it("give null for a text that is not the record of a machine", () => {
    const good = { format: MACHINE_DESCRIPTION_FORMAT, ...machine };
    const bad: unknown[] = [
      undefined,
      42,
      "",
      "not JSON",
      "[]",
      JSON.stringify({ ...good, format: "runner-machine/2" }),
      JSON.stringify({ ...good, configuration: SECRET }),
      JSON.stringify({ ...good, name: "Rd-42" }),
      JSON.stringify({ ...good, repository: "octo" }),
      JSON.stringify({ ...good, runId: 0 }),
      JSON.stringify({ ...good, runAttempt: 1.5 }),
      JSON.stringify({ ...good, size: undefined }),
    ];
    for (const value of bad) expect(parseMachineDescription(value)).toBeNull();
  });

  it("refuses to write a record that is not valid", () => {
    expect(() => machineDescription({ ...machine, name: "a name" })).toThrow(RangeError);
    expect(() => machineDescription({ ...machine, runId: -1 })).toThrow(RangeError);
  });
});

describe("checkSettingsDocument", () => {
  it("gives a document that parseCheckSettings reads back to the same settings", async () => {
    const text = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
    const repository = fc.tuple(text, text).map(([owner, name]) => `${owner}/${name}`);
    const id = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });
    await fc.assert(
      fc.property(fc.uniqueArray(repository, { minLength: 1, maxLength: 4 }), id, id, (repositories, runId, runAttempt) => {
        const settings: CheckSettings = {
          rules: { repositories, events: ["push"], actors: ["octo"] },
          run: { repository: repositories[0]!, runId, runAttempt },
        };
        const read = parseCheckSettings(JSON.parse(JSON.stringify(checkSettingsDocument(settings))));
        expect(read.ok).toBe(true);
        if (read.ok) expect(read.settings).toEqual(settings);
      }),
    );
  });
});

describe("createProxmoxProvider", () => {
  const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
  const base: ProxmoxProviderOptions = { api: fake.api, pool: POOL, sizes: { small: { node: NODE, template: TEMPLATE } } };

  it("accepts good options, and refuses each option that is not valid", () => {
    expect(() => createProxmoxProvider(base)).not.toThrow();
    const bad: ProxmoxProviderOptions[] = [
      { ...base, pool: "a pool" },
      { ...base, sizes: {} },
      { ...base, sizes: { Small: { node: NODE, template: TEMPLATE } } },
      { ...base, sizes: { small: { node: "node one", template: TEMPLATE } } },
      { ...base, sizes: { small: { node: NODE, template: 99 } } },
      { ...base, sizes: { small: { node: NODE, template: TEMPLATE, cores: 0 } } },
      { ...base, sizes: { small: { node: NODE, template: TEMPLATE, memory: 8 } } },
      { ...base, files: { check: "/run/a", configuration: "/run/a" } },
      { ...base, files: { check: "run/a", configuration: "/run/b" } },
      { ...base, files: { check: "/run/a", configuration: "/run/" } },
      { ...base, vmids: { low: 99, high: 200 } },
      { ...base, vmids: { low: 9100, high: 9001 } },
      { ...base, vmids: { low: 9001.5, high: 9099 } },
      { ...base, vmids: { low: 8990, high: 9010 } },
      { ...base, macPrefix: "03:72:64" },
      { ...base, macPrefix: "02:72" },
    ];
    for (const options of bad) expect(() => createProxmoxProvider(options)).toThrow(RangeError);
    expect(() => createProxmoxProvider({ ...base, vmids: { low: 9001, high: 9001 } })).not.toThrow();
    expect(() => createProxmoxProvider({ ...base, macPrefix: "02:72:64" })).not.toThrow();
  });
});

describe("machineMac, macPrefixProblem and withMac", () => {
  const PREFIX = "02:72:64";

  it("give the prefix and the low 24 bits of the VMID, in upper case", () => {
    expect(machineMac(PREFIX, 9001)).toBe("02:72:64:00:23:29");
    expect(machineMac("0a:bc:de", 999_999_999)).toBe("0A:BC:DE:9A:C9:FF");
  });

  it("refuse a prefix that is not a locally administered unicast address, and a value that is not a VMID", () => {
    for (const prefix of ["", "02:72", "02:72:64:00", "zz:00:00", "00:72:64", "01:00:5e", "03:72:64"]) {
      expect(macPrefixProblem(prefix)).toBeDefined();
      expect(() => machineMac(prefix, 9001)).toThrow(RangeError);
    }
    for (const prefix of [PREFIX, "06:00:00", "FE:FF:FF"]) expect(macPrefixProblem(prefix)).toBeUndefined();
    expect(() => machineMac(PREFIX, 99)).toThrow(RangeError);
    expect(() => machineMac(PREFIX, 9001.5)).toThrow(RangeError);
  });

  it("give two VMIDs that differ by less than 2^24 two different unicast addresses of the prefix", async () => {
    const span = 0x1000000;
    await fc.assert(
      fc.property(fc.integer({ min: 100, max: 999_999_999 - span }), fc.integer({ min: 1, max: span - 1 }), (vmid, step) => {
        const one = machineMac(PREFIX, vmid);
        const two = machineMac(PREFIX, vmid + step);
        expect(one).not.toBe(two);
        for (const mac of [one, two]) {
          expect(mac).toMatch(/^02:72:64(?::[0-9A-F]{2}){3}$/);
          expect(Number.parseInt(mac.slice(0, 2), 16) & 0b11).toBe(0b10);
        }
      }),
    );
  });

  it("change only the MAC address of a network device, in each form of Proxmox VE", () => {
    const mac = "02:72:64:00:23:29";
    expect(withMac("virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1", mac)).toBe(`virtio=${mac},bridge=vmbr0,firewall=1`);
    expect(withMac("e1000-82540em=BC:24:11:AA:BB:CC,bridge=vmbr1,tag=5", mac)).toBe(`e1000-82540em=${mac},bridge=vmbr1,tag=5`);
    expect(withMac("model=virtio,bridge=vmbr0,macaddr=BC:24:11:AA:BB:CC", mac)).toBe(`model=virtio,macaddr=${mac},bridge=vmbr0`);
    expect(withMac("virtio,bridge=vmbr0", mac)).toBe(`virtio=${mac},bridge=vmbr0`);
    expect(withMac("", mac)).toBeNull();
    expect(withMac("bridge=vmbr0,virtio=BC:24:11:AA:BB:CC", mac)).toBeNull();
    expect(withMac("virtio=BC:24:11:AA:BB:CC", "02:72:64")).toBeNull();
  });
});

describe("a prefix of the MAC addresses", () => {
  const PREFIX = "02:72:64";
  const RANGE: VmidRange = { low: 9001, high: 9003 };
  const OTHER = "rd-43-1-0000abcd";

  it("give the next machine of a VMID the MAC address of the old machine, set before its start", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
    const s: Setup = { fake, ...providerOn(fake, RANGE, PREFIX) };
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const first = vmNamed(fake, NAME)!;
    const device = first.net0;
    expect(first.vmid).toBe(9001);
    expect(device).toBe(`virtio=${machineMac(PREFIX, 9001)},bridge=vmbr0,firewall=1`);
    const set = fake.requests.findIndex((request) => request.method === "PUT" && request.parameters["net0"] !== undefined);
    const start = fake.requests.findIndex((request) => request.path.endsWith("/status/start"));
    expect(set).toBeGreaterThanOrEqual(0);
    expect(set).toBeLessThan(start);

    await s.provider.destroy(NAME, SIGNAL);
    await until(s, NAME, "absent");
    await make(s, record(OTHER, 43));
    await until(s, OTHER, "operating");
    expect(vmNamed(fake, OTHER)).toMatchObject({ vmid: 9001, net0: device });
  });

  it("keep the MAC address that Proxmox VE gives, with no prefix", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
    const s: Setup = { fake, ...providerOn(fake, RANGE) };
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const device = vmNamed(fake, NAME)!.net0;
    await s.provider.destroy(NAME, SIGNAL);
    await until(s, NAME, "absent");
    await make(s, record(OTHER, 43));
    await until(s, OTHER, "operating");
    expect(vmNamed(fake, OTHER)?.vmid).toBe(9001);
    expect(vmNamed(fake, OTHER)?.net0).not.toBe(device);
    expect(fake.requests.some((request) => request.parameters["net0"] !== undefined)).toBe(false);
  });

  it("stop a machine whose clone has no network device that the provider can change", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
    const s: Setup = { fake, ...providerOn(fake, RANGE, PREFIX) };
    await make(s, record(NAME));
    vmNamed(fake, NAME)!.net0 = "";
    await until(s, NAME, "stopped");
    expect(s.problems.some((text) => text.includes("net0"))).toBe(true);
    expect(fake.requests.some((request) => request.path.endsWith("/status/start"))).toBe(false);
  });
});

describe("make and machines", () => {
  it("make a linked clone in the pool, set its size, start it, write the two files, and only then show it operating", async () => {
    const s = setup({ ticks: { clone: 2, start: 2, boot: 3 } });
    const machine = record(NAME);
    await make(s, machine);
    const seen: MachineStatus[] = [];
    for (let list = 0; list < 30; list += 1) {
      const status = (await statuses(s))[NAME];
      expect(status).toBeDefined();
      seen.push(status!);
      const vm = vmNamed(s.fake, NAME);
      if (status === "operating") {
        expect(vm?.files.get(MACHINE_FILES.configuration)).toBe(SECRET);
        break;
      }
      expect(vm?.files.has(MACHINE_FILES.configuration) ?? false).toBe(false);
      s.fake.tick();
    }
    expect(seen.at(-1)).toBe("operating");
    expect(seen.slice(0, -1).every((status) => status === "making")).toBe(true);

    const vm = vmNamed(s.fake, NAME)!;
    expect(vm).toMatchObject({ pool: POOL, status: "running", cores: 2, memory: 2048, lock: "" });
    expect(vm.tags).toEqual([DELIVERED_TAG]);
    expect(parseMachineDescription(vm.description)).toEqual(machine);
    const check = parseCheckSettings(JSON.parse(vm.files.get(MACHINE_FILES.check)!));
    expect(check).toEqual({ ok: true, settings: settingsOf(machine) });
    expect(s.fake.vm(TEMPLATE)).toMatchObject({ pool: null, tags: [], status: "stopped", lock: "" });
    expect(s.fake.vm(TEMPLATE)?.files.size).toBe(0);
    expect(s.problems).toEqual([]);
    expect(await statuses(s)).toEqual({ [NAME]: "operating" });
  });

  it("send the configuration only in the body of the file write to its path", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const sent = s.fake.requests.filter((request) => carries(request, SECRET));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", parameters: { file: MACHINE_FILES.configuration, content: SECRET } });
    expect(sent[0]!.path).toBe(`/nodes/${NODE}/qemu/${vmNamed(s.fake, NAME)!.vmid}/agent/file-write`);
    expect(s.problems.join("\n")).not.toContain(SECRET);
  });

  it("show a delivered machine as operating after a restart, and a machine with no delivery as stopped", async () => {
    const s = setup();
    const other = "rd-43-1-0000abcd";
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    await make(s, record(other, 43));
    s.fake.tick();
    const later = providerOn(s.fake);
    const listed = await later.provider.machines(SIGNAL);
    expect(Object.fromEntries(listed.map((each) => [each.machine.name, each.status]))).toEqual({ [NAME]: "operating", [other]: "stopped" });
  });

  it("remove a tag delivered that the clone got from its template", async () => {
    const s = setup({ templateTags: ["ci", DELIVERED_TAG], ticks: { boot: 4 } });
    await make(s, record(NAME));
    s.fake.tick();
    await statuses(s);
    expect(vmNamed(s.fake, NAME)?.tags).toEqual(["ci"]);
    s.fake.tick();
    expect(vmNamed(s.fake, NAME)?.status).toBe("running");
    const later = providerOn(s.fake);
    expect((await later.provider.machines(SIGNAL)).map((each) => each.status)).toEqual(["stopped"]);
    await until(s, NAME, "operating");
    expect(vmNamed(s.fake, NAME)?.tags).toEqual(["ci", DELIVERED_TAG]);
  });

  it("give two makes at the same time two different VMIDs", async () => {
    const s = setup();
    const other = "rd-43-1-0000abcd";
    await Promise.all([make(s, record(NAME)), make(s, record(other, 43))]);
    const ids = [vmNamed(s.fake, NAME)?.vmid, vmNamed(s.fake, other)?.vmid];
    expect(ids.every((id) => id !== undefined)).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  it("try a new VMID when the clone finds the VMID taken", async () => {
    const s = setup();
    s.fake.answerNext((request) => request.path.endsWith("/clone"), {
      status: 500,
      message: "unable to create VM 100: config file already exists",
      data: null,
    });
    await make(s, record(NAME));
    expect(s.fake.requests.filter((request) => request.path.endsWith("/clone"))).toHaveLength(2);
    await until(s, NAME, "operating");
  });

  it("refuse a size with no template, a name that it has, and a configuration that is empty or too long", async () => {
    const s = setup();
    await expect(s.provider.make({ machine: { ...record(NAME), size: "large" }, configuration: SECRET, check: settingsOf(record(NAME)) }, SIGNAL)).rejects.toThrow(
      RangeError,
    );
    await expect(make(s, record(NAME), "")).rejects.toThrow(RangeError);
    await expect(make(s, record(NAME), "x".repeat(FILE_WRITE_LIMIT + 1))).rejects.toThrow(RangeError);
    await make(s, record(NAME));
    await expect(make(s, record(NAME))).rejects.toThrow(RangeError);
  });

  it("stop a machine whose clone fails, and tell the problem", async () => {
    const s = setup();
    s.fake.failNext("clone", "storage full");
    await make(s, record(NAME));
    await until(s, NAME, "stopped");
    expect(s.problems.some((text) => text.includes("clone") && text.includes("storage full"))).toBe(true);
    await s.provider.destroy(NAME, SIGNAL);
    await until(s, NAME, "absent");
  });

  it("keep a machine with no guest agent in making, and tell it once", async () => {
    const s = setup({ agent: false });
    await make(s, record(NAME));
    for (let list = 0; list < 10; list += 1) {
      expect((await statuses(s))[NAME]).toBe("making");
      s.fake.tick();
    }
    expect(s.problems.filter((text) => text.includes("no guest agent"))).toHaveLength(1);
    expect(s.fake.requests.some((request) => request.path.endsWith("/file-write"))).toBe(false);
  });

  it("stop a machine whose guest powers off before its delivery", async () => {
    const s = setup({ ticks: { boot: 5 } });
    await make(s, record(NAME));
    for (let list = 0; list < 10 && vmNamed(s.fake, NAME)?.status !== "running"; list += 1) {
      await statuses(s);
      s.fake.tick();
    }
    s.fake.powerOff(vmNamed(s.fake, NAME)!.vmid);
    await until(s, NAME, "stopped");
    expect(s.fake.requests.some((request) => carries(request, SECRET))).toBe(false);
  });

  it("stop a machine when Proxmox VE refuses its size", async () => {
    const s = setup();
    s.fake.answerNext((request) => request.method === "PUT" && request.parameters["cores"] !== undefined, {
      status: 500,
      message: "VM is locked (backup)",
      data: null,
    });
    await make(s, record(NAME));
    await until(s, NAME, "stopped");
    expect(s.problems.some((text) => text.includes("size") && text.includes("locked"))).toBe(true);
  });

  it("tell only the status when the write of the configuration fails, and try it again", async () => {
    const s = setup();
    s.fake.answerNext((request) => request.parameters["file"] === MACHINE_FILES.configuration, {
      status: 500,
      message: `cannot write ${SECRET}`,
      data: null,
    });
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    expect(s.problems.some((text) => text.includes("the status 500"))).toBe(true);
    expect(s.problems.join("\n")).not.toContain(SECRET);
    expect(vmNamed(s.fake, NAME)?.files.get(MACHINE_FILES.configuration)).toBe(SECRET);
  });

  it("show a machine that an operator removed as absent", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    s.fake.remove(vmNamed(s.fake, NAME)!.vmid);
    expect(await statuses(s)).toEqual({});
    await s.provider.destroy(NAME, SIGNAL);
  });

  it("never touch a VM of the pool with no record, nor a VM outside the pool", async () => {
    const s = setup();
    s.fake.occupy(FOREIGN, NODE, true);
    s.fake.occupy(OUTSIDE, NODE, false);
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    await s.provider.destroy(`vm-${FOREIGN}`, SIGNAL);
    await s.provider.destroy(`vm-${OUTSIDE}`, SIGNAL);
    await statuses(s);
    const touched = s.fake.requests.map((request) => ({ request, vmid: vmidOfPath(request.path) }));
    expect(touched.filter((each) => each.vmid === OUTSIDE)).toEqual([]);
    expect(touched.filter((each) => each.vmid === FOREIGN).map((each) => `${each.request.method} ${each.request.path}`)).toEqual([
      `GET /nodes/${NODE}/qemu/${FOREIGN}/config`,
    ]);
    expect(s.problems.filter((text) => text.includes(`The VM ${FOREIGN} `))).toHaveLength(1);
    expect(s.fake.vm(FOREIGN)).toMatchObject({ status: "stopped", lock: "", pool: POOL });
  });
});

describe("a range of VMIDs", () => {
  const RANGE: VmidRange = { low: 9001, high: 9003 };

  it("give each machine a VMID of the range, skip a VMID that is taken, and refuse a make when the range is full", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
    fake.occupy(9001, NODE, false);
    const s: Setup = { fake, ...providerOn(fake, RANGE) };
    await Promise.all([make(s, record(NAME)), make(s, record("rd-43-1-0000abcd", 43))]);
    expect([vmNamed(fake, NAME)?.vmid, vmNamed(fake, "rd-43-1-0000abcd")?.vmid].sort()).toEqual([9002, 9003]);
    await expect(make(s, record("rd-44-1-0000abcd", 44))).rejects.toThrow("The provider found no free VMID from 9001 to 9003.");
    expect(fake.requests.filter((request) => request.path.endsWith("/clone")).map((request) => request.parameters["newid"]).sort()).toEqual([9002, 9003]);
    await until(s, NAME, "operating");
  });

  it("never see or touch a VM of the pool outside the range, also with the record of a machine", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
    const wide: Setup = { fake, ...providerOn(fake) };
    await make(wide, record(NAME));
    await until(wide, NAME, "operating");
    const outside = vmNamed(fake, NAME)!.vmid;
    expect(outside < RANGE.low || outside > RANGE.high).toBe(true);
    const ranged: Setup = { fake, ...providerOn(fake, RANGE) };
    const before = fake.requests.length;
    expect(await statuses(ranged)).toEqual({});
    await ranged.provider.destroy(NAME, SIGNAL);
    const touched = fake.requests.slice(before).filter((request) => vmidOfPath(request.path) === outside);
    expect(touched).toEqual([]);
    expect(vmNamed(fake, NAME)).toMatchObject({ status: "running", pool: POOL });
  });
});

describe("destroy", () => {
  it("stop an operating machine, delete it, and then show it as absent", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const vmid = vmNamed(s.fake, NAME)!.vmid;
    await s.provider.destroy(NAME, SIGNAL);
    await until(s, NAME, "absent");
    expect(s.fake.vm(vmid)).toBeUndefined();
    const ends = changes(s.fake.requests).filter((request) => vmidOfPath(request.path) === vmid).map((request) => request.method);
    expect(ends.slice(-2)).toEqual(["POST", "DELETE"]);
    expect(s.fake.requests.find((request) => request.method === "DELETE")?.parameters).toEqual({ purge: 1, "destroy-unreferenced-disks": 1 });
    expect(s.fake.vms().map((vm) => vm.vmid)).toEqual([TEMPLATE]);
  });

  it("wait for a clone in flight, then delete the VM, with no start and no file", async () => {
    const s = setup({ ticks: { clone: 3 } });
    await make(s, record(NAME));
    await s.provider.destroy(NAME, SIGNAL);
    await until(s, NAME, "absent");
    expect(s.fake.vms().map((vm) => vm.vmid)).toEqual([TEMPLATE]);
    expect(s.fake.requests.some((request) => request.path.endsWith("/status/start") || request.path.endsWith("/file-write"))).toBe(false);
  });

  it("succeed for a machine that is not there", async () => {
    const s = setup();
    await s.provider.destroy("rd-1-1-00000000", SIGNAL);
    expect(changes(s.fake.requests)).toEqual([]);
  });

  it("try a failed delete again", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    s.fake.failNext("delete", "storage busy");
    await s.provider.destroy(NAME, SIGNAL);
    await until(s, NAME, "absent");
    expect(s.fake.vms().map((vm) => vm.vmid)).toEqual([TEMPLATE]);
    expect(s.problems.some((text) => text.includes("storage busy"))).toBe(true);
  });
});

describe("the property of the provider", () => {
  type Action =
    | { readonly kind: "make"; readonly index: number }
    | { readonly kind: "list" }
    | { readonly kind: "tick"; readonly count: number }
    | { readonly kind: "destroy"; readonly index: number }
    | { readonly kind: "power-off"; readonly index: number }
    | { readonly kind: "remove"; readonly index: number }
    | { readonly kind: "fail"; readonly task: FakeTaskKind };

  const index = fc.integer({ min: 0, max: 2 });
  const action: fc.Arbitrary<Action> = fc.oneof(
    index.map((each) => ({ kind: "make" as const, index: each })),
    fc.constant({ kind: "list" as const }),
    fc.integer({ min: 1, max: 3 }).map((count) => ({ kind: "tick" as const, count })),
    index.map((each) => ({ kind: "destroy" as const, index: each })),
    index.map((each) => ({ kind: "power-off" as const, index: each })),
    index.map((each) => ({ kind: "remove" as const, index: each })),
    fc.constantFrom<FakeTaskKind>("clone", "start", "stop", "delete").map((task) => ({ kind: "fail" as const, task })),
  );
  const names = [0, 1, 2].map((each) => `rd-7-1-0000000${each}`);
  const secretOf = (each: number): string => `jit-SECRET-${each}-${"q".repeat(each + 1)}`;

  it("keeps each configuration in its own machine, touches only its own VMs, and ends with an empty pool", async () => {
    await fc.assert(
      fc.property(fc.array(action, { maxLength: 40 }), fc.integer({ min: 1, max: 3 }), async (actions, boot) => {
        const s = setup({ ticks: { clone: 2, start: 1, stop: 1, delete: 1, boot } });
        s.fake.occupy(FOREIGN, NODE, true);
        s.fake.occupy(OUTSIDE, NODE, false);
        const made = new Set<number>();

        const holds = (shown: Record<string, MachineStatus>): void => {
          const vmidOfName = new Map<string, number>();
          for (const request of s.fake.requests) {
            if (request.path.endsWith("/clone")) vmidOfName.set(String(request.parameters["name"]), Number(request.parameters["newid"]));
          }
          for (const request of s.fake.requests) {
            for (const [each, name] of names.entries()) {
              if (!carries(request, secretOf(each))) continue;
              expect(request.method).toBe("POST");
              expect(request.parameters["file"]).toBe(MACHINE_FILES.configuration);
              expect(request.path).toBe(`/nodes/${NODE}/qemu/${vmidOfName.get(name)}/agent/file-write`);
            }
            const vmid = vmidOfPath(request.path);
            expect(vmid === OUTSIDE).toBe(false);
            if (request.method !== "GET") {
              expect(vmid === FOREIGN).toBe(false);
              if (vmid === TEMPLATE) expect(request.path.endsWith("/clone")).toBe(true);
            }
          }
          const problems = s.problems.join("\n");
          for (const each of names.keys()) expect(problems).not.toContain(secretOf(each));
          for (const [each, name] of names.entries()) {
            if (shown[name] === "operating") expect(vmNamed(s.fake, name)?.files.get(MACHINE_FILES.configuration)).toBe(secretOf(each));
          }
          expect(s.fake.vm(TEMPLATE)).toMatchObject({ pool: null, tags: [], status: "stopped", lock: "", description: "" });
          expect(s.fake.vm(FOREIGN)).toMatchObject({ pool: POOL, status: "stopped", lock: "" });
        };

        for (const step of actions) {
          switch (step.kind) {
            case "make":
              if (made.has(step.index)) break;
              made.add(step.index);
              await s.provider.make({ machine: record(names[step.index]!, 7), configuration: secretOf(step.index), check: settingsOf(record(names[step.index]!, 7)) }, SIGNAL);
              break;
            case "list":
              holds(await statuses(s));
              break;
            case "tick":
              s.fake.tick(step.count);
              break;
            case "destroy":
              await s.provider.destroy(names[step.index]!, SIGNAL);
              break;
            case "power-off":
            case "remove": {
              const vm = vmNamed(s.fake, names[step.index]!);
              if (vm === undefined) break;
              if (step.kind === "remove") s.fake.remove(vm.vmid);
              else s.fake.powerOff(vm.vmid);
              break;
            }
            case "fail":
              s.fake.failNext(step.task, "a fault of the test");
              break;
          }
        }

        for (const each of names) await s.provider.destroy(each, SIGNAL);
        let shown = await statuses(s);
        for (let list = 0; list < 200 && Object.keys(shown).length > 0; list += 1) {
          s.fake.tick();
          shown = await statuses(s);
          // A destroy that the dispatcher repeats on its timer. The provider tolerates it in each state.
          if (list % 5 === 4) for (const name of Object.keys(shown)) await s.provider.destroy(name, SIGNAL);
        }
        holds(shown);
        expect(shown).toEqual({});
        expect(s.fake.vms().filter((vm) => vm.pool === POOL).map((vm) => vm.vmid)).toEqual([FOREIGN]);
        expect(s.fake.vms().filter((vm) => !vm.template && vm.vmid !== FOREIGN && vm.vmid !== OUTSIDE)).toEqual([]);
      }),
      { numRuns: 150 },
    );
  });
});

describe("the first address of a machine", () => {
  const listed = async (s: Setup): Promise<unknown> => (await s.provider.machines(SIGNAL)).find((each) => each.machine.name === NAME);
  const reads = (s: Setup): number => s.fake.requests.filter((request) => request.path.endsWith("/agent/network-get-interfaces")).length;

  it("is null while the guest agent shows only the loopback address and a bridge of containers", async () => {
    const s = setup({ address: () => null });
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    expect(await listed(s)).toMatchObject({ status: "operating", address: null });
    const vm = vmNamed(s.fake, NAME);
    if (vm === undefined) throw new Error("The machine is not there.");
    vm.address = "169.254.7.9";
    expect(await listed(s)).toMatchObject({ address: null });
  });

  it("is the uptime of the read that shows the address first, and the provider does not read it again", async () => {
    const s = setup({ address: () => null });
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const vm = vmNamed(s.fake, NAME);
    if (vm === undefined) throw new Error("The machine is not there.");
    s.fake.tick(7);
    vm.address = "192.0.2.7";
    const uptime = vm.uptime;
    expect(await listed(s)).toMatchObject({ address: uptime });
    const before = reads(s);
    s.fake.tick(20);
    expect(await listed(s)).toMatchObject({ address: uptime });
    expect(reads(s)).toBe(before);
  });

  it("is absent when the read fails or the uptime is not there, and the list does not fail", async () => {
    const s = setup();
    const refused = { status: 500, message: "error", data: null };
    s.fake.answerNext((request) => request.path.endsWith("/agent/network-get-interfaces"), refused);
    s.fake.answerNext((request) => request.path.endsWith("/status/current"), refused);
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    expect(await listed(s)).toEqual({ machine: record(NAME), status: "operating", memory: { guestMb: 512 }, traffic: expect.any(Object) });
    expect(await listed(s)).toMatchObject({ address: expect.any(Number) });
  });

  it("is absent for a machine that another provider made, because its uptime does not tell the time of the address", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const next: Setup = { fake: s.fake, ...providerOn(s.fake) };
    const before = reads(s);
    expect(await listed(next)).toEqual({ machine: record(NAME), status: "operating", memory: { guestMb: 512 }, traffic: expect.any(Object) });
    expect(reads(s)).toBe(before);
  });
});

describe("guestMemoryMb", () => {
  const meminfo = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

  it.each<[string, unknown, number | null]>([
    ["the total minus the available memory, in MiB", meminfo(["MemTotal:        8388608 kB", "MemFree:         1048576 kB", "MemAvailable:    5242880 kB"]), 3072],
    ["a part of a MiB as one MiB", meminfo(["MemTotal:       2048 kB", "MemAvailable:   1023 kB"]), 2],
    ["0 when all the memory is available", meminfo(["MemTotal: 4096 kB", "MemAvailable: 4096 kB"]), 0],
    ["each line in any sequence, with other lines and a line end of Windows", "Active(anon):  5 kB\r\nMemAvailable:  1024 kB\r\nMemTotal:  3072 kB\r\n", 2],
    ["null with no MemAvailable", meminfo(["MemTotal:  3072 kB", "MemFree:  1024 kB"]), null],
    ["null with no MemTotal", meminfo(["MemAvailable:  1024 kB"]), null],
    ["null when the available memory is more than the total", meminfo(["MemTotal:  1024 kB", "MemAvailable:  2048 kB"]), null],
    ["null for a value with another unit", meminfo(["MemTotal:  3 MB", "MemAvailable:  1 MB"]), null],
    ["null for a value that is not text", { content: "MemTotal: 1 kB" }, null],
  ])("gives %s", (_name, text, expected) => {
    expect(guestMemoryMb(text)).toBe(expected);
  });
});

describe("the memory of a machine", () => {
  const reads = (fake: FakeProxmox): ProxmoxRequest[] => fake.requests.filter((request) => request.path.endsWith("/agent/file-read"));

  it("read the memory of each operating machine at each list, and give it with the machine", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    // The machine is not operating before the last list. Thus it has no read before the last list.
    expect(reads(s.fake)).toHaveLength(1);
    expect(reads(s.fake)[0]?.method).toBe("GET");
    expect(reads(s.fake)[0]?.parameters).toEqual({ file: MEMINFO_FILE });
    const vm = vmNamed(s.fake, NAME)!;
    vm.used = 1500;
    expect((await s.provider.machines(SIGNAL)).find((each) => each.machine.name === NAME)?.memory).toEqual({ guestMb: 1500 });
    vm.used = 700;
    expect((await s.provider.machines(SIGNAL)).find((each) => each.machine.name === NAME)?.memory).toEqual({ guestMb: 700 });
    expect(s.problems).toEqual([]);
  });

  it("give the memory on the host from the list of the VMs, also with no read in the guest", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
    const provider = createProxmoxProvider({ api: fake.api, pool: POOL, sizes: { small: { node: NODE, template: TEMPLATE } }, memory: false });
    const s = { fake, provider, problems: [] };
    await make(s, record(NAME));
    const vm = vmNamed(fake, NAME)!;
    vm.host = 100;
    expect((await provider.machines(SIGNAL))[0]).not.toHaveProperty("hostMb");
    await until(s, NAME, "operating");
    const requests = fake.requests.length;
    vm.host = 4300.5;
    expect((await provider.machines(SIGNAL)).map((each) => each.hostMb)).toEqual([4301]);
    // The value comes from the one request of the list.
    expect(fake.requests.length - requests).toBe(1);
    vm.host = null;
    expect((await provider.machines(SIGNAL))[0]).not.toHaveProperty("hostMb");
  });

  it("give no memory for a failed read, tell only the first failure of a sequence, and read again at the next list", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const vm = vmNamed(s.fake, NAME)!;
    const isRead = (request: ProxmoxRequest): boolean => request.path.endsWith("/agent/file-read");
    s.fake.answerNext(isRead, { status: 500, message: "QEMU guest agent is not running", data: null });
    s.fake.answerNext(isRead, { status: 200, message: "OK", data: { content: "MemTotal: 1024 kB\n" } });
    for (let list = 0; list < 2; list += 1) {
      const listed = await s.provider.machines(SIGNAL);
      expect(listed.find((each) => each.machine.name === NAME)).toEqual({ machine: record(NAME), status: "operating", address: 1, traffic: expect.any(Object) });
    }
    expect(s.problems).toHaveLength(1);
    expect(s.problems[0]).toContain("did not give the memory of the machine");
    expect(s.problems[0]).toContain("QEMU guest agent is not running");
    vm.used = 900;
    expect((await s.provider.machines(SIGNAL)).find((each) => each.machine.name === NAME)?.memory).toEqual({ guestMb: 900 });
    // A failure after a good read is the first failure of a new sequence.
    vm.used = null;
    await s.provider.machines(SIGNAL);
    expect(s.problems).toHaveLength(2);
    expect(s.problems[1]).toContain("no MemTotal and MemAvailable");
  });

  it("give no memory when the read throws, and do not fail the list", async () => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const failing: MachineProvider = createProxmoxProvider({
      api: {
        request: (request, signal) =>
          request.path.endsWith("/agent/file-read") ? Promise.reject(new Error("socket hang up")) : s.fake.api.request(request, signal),
      },
      pool: POOL,
      sizes: { small: { node: NODE, template: TEMPLATE } },
      problem: (text) => s.problems.push(text),
    });
    expect(await failing.machines(SIGNAL)).toEqual([{ machine: record(NAME), status: "operating", traffic: expect.any(Object) }]);
    expect(s.problems).toEqual([`Proxmox VE did not give the memory of the machine "${NAME}": socket hang up.`]);
  });

  it("send no read with the option memory false", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE }] });
    const provider = createProxmoxProvider({ api: fake.api, pool: POOL, sizes: { small: { node: NODE, template: TEMPLATE } }, memory: false });
    const s: Setup = { fake, provider, problems: [] };
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const listed = await provider.machines(SIGNAL);
    expect(listed).toEqual([{ machine: record(NAME), status: "operating", address: 1, traffic: expect.any(Object) }]);
    expect(reads(fake)).toEqual([]);
  });
});

describe("the network traffic of a machine", () => {
  const listed = async (s: Setup): Promise<ProviderMachine | undefined> => (await s.provider.machines(SIGNAL)).find((each) => each.machine.name === NAME);
  const operating = async (): Promise<{ s: Setup; vm: FakeVm }> => {
    const s = setup();
    await make(s, record(NAME));
    await until(s, NAME, "operating");
    const vm = vmNamed(s.fake, NAME);
    if (vm === undefined) throw new Error("The machine is not there.");
    return { s, vm };
  };

  it("is the counts of the host, from the point of view of the machine, and it needs no request", async () => {
    const { s, vm } = await operating();
    await listed(s);
    vm.download = 1_000_000;
    const old = { netin: vm.netin, netout: vm.netout };
    s.fake.tick(30);
    const before = s.fake.requests.length;
    expect((await listed(s))?.traffic).toEqual({ received: old.netin + 30_000_000, sent: old.netout + 30 });
    // The one other request is the read of the memory.
    expect(s.fake.requests.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual(["GET /cluster/resources", `GET /nodes/${NODE}/qemu/${String(vm.vmid)}/agent/file-read`]);
  });

  it("is also there for a machine that another provider made, because the count starts with the machine", async () => {
    const { s, vm } = await operating();
    const next: Setup = { fake: s.fake, ...providerOn(s.fake) };
    expect((await listed(next))?.traffic).toEqual({ received: vm.netin, sent: vm.netout });
  });

  it("is absent for a machine that stopped, and for a count that is not readable", async () => {
    const { s, vm } = await operating();
    const row = { type: "qemu", vmid: vm.vmid, node: NODE, name: NAME, pool: vm.pool, status: "running", tags: vm.tags.join(";") };
    for (const counts of [{}, { netin: 5 }, { netin: -1, netout: 2 }, { netin: "5", netout: 2 }, { netin: 0.5, netout: 2 }]) {
      s.fake.answerNext((request) => request.path === "/cluster/resources", { status: 200, message: "OK", data: [{ ...row, ...counts }] });
      const machine = await listed(s);
      expect(machine?.status).toBe("operating");
      expect(machine, JSON.stringify(counts)).not.toHaveProperty("traffic");
    }
    s.fake.powerOff(vm.vmid);
    const stopped = await listed(s);
    expect(stopped?.status).toBe("stopped");
    expect(stopped).not.toHaveProperty("traffic");
  });
});
