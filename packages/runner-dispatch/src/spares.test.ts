import { fakeClock } from "@mark1russell7/algebra/clock";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createDispatcher, type DispatcherOptions, type PassReport } from "./dispatcher.ts";
import type { TrustRules } from "./policy.ts";
import type { MachineProvider, MachineStatus, StopSignal } from "./ports.ts";
import {
  createProxmoxProvider,
  CURRENT_TEMPLATE_TAG,
  MACHINE_FILES,
  machineDescription,
  type ProxmoxAnswer,
  type ProxmoxApi,
  type ProxmoxProviderOptions,
  type ProxmoxRequest,
  type ProxmoxSize,
  SPARE_DESCRIPTION_FORMAT,
  SPARE_SECONDS,
} from "./proxmox.ts";
import { privilegeNeeds } from "./privileges.ts";
import type { MachineRecord } from "./records.ts";
import type { DispatchSettings } from "./settings.ts";
import { SLOT_GRANT_FORMAT } from "./slots.ts";
import { countingSuffix, fakeProxmox, fakeWorld, type FakeProxmox, type FakeProxmoxOptions, type FakeVm } from "./testing.ts";

const POOL = "runners";
const NODE = "pve1";
const TEMPLATE = 9000;
const SIGNAL: StopSignal = { aborted: false };
const RULES: TrustRules = { repositories: ["octo/app"], events: ["push"], actors: ["octo"] };
const SECRET = "jit-configuration-SECRET-91c2";
const SMALL: ProxmoxSize = { node: NODE, template: TEMPLATE, cores: 2, memory: 2048 };
const LARGE: ProxmoxSize = { node: NODE, template: TEMPLATE, cores: 8, memory: 8192 };
const TICKS = { clone: 2, start: 1, stop: 1, delete: 1, boot: 5 };

const record = (name: string, size = "small"): MachineRecord => ({ name, size, repository: "octo/app", runId: 42, runAttempt: 1 });

interface Stage {
  readonly fake: FakeProxmox;
  readonly provider: MachineProvider;
  readonly problems: string[];
}

const providerOn = (fake: FakeProxmox, over: Partial<ProxmoxProviderOptions> = {}): Stage => {
  const problems: string[] = [];
  return { fake, problems, provider: createProxmoxProvider({ api: fake.api, pool: POOL, sizes: { small: SMALL }, problem: (text) => problems.push(text), ...over }) };
};
const stage = (over: Partial<ProxmoxProviderOptions> = {}, ticks: FakeProxmoxOptions["ticks"] = TICKS): Stage =>
  providerOn(fakeProxmox({ pool: POOL, templates: [{ vmid: TEMPLATE, node: NODE, agent: true }], ticks }), over);

const make = (s: Stage, machine: MachineRecord, configuration = SECRET): Promise<void> =>
  s.provider.make({ machine, configuration, check: { rules: RULES, run: { repository: machine.repository, runId: machine.runId, runAttempt: machine.runAttempt } } }, SIGNAL);
const statuses = async (s: Stage): Promise<Record<string, MachineStatus>> =>
  Object.fromEntries((await s.provider.machines(SIGNAL)).map((each) => [each.machine.name, each.status]));
const clones = (fake: FakeProxmox): ProxmoxRequest[] => fake.requests.filter((request) => request.path.endsWith("/clone"));
const poolVms = (fake: FakeProxmox): FakeVm[] => fake.vms().filter((vm) => vm.pool === POOL && !vm.template);

/** This function does the calls of one pass: a list, then the spares. */
const round = async (s: Stage, counts: Record<string, number>, ticks = 1): Promise<{ readonly ready: number; readonly total: number }> => {
  await s.provider.machines(SIGNAL);
  const count = await s.provider.spares!(counts, SIGNAL);
  s.fake.tick(ticks);
  return count;
};
/** This function does passes until the spares are ready. */
const warm = async (s: Stage, counts: Record<string, number>, limit = 20): Promise<void> => {
  const wanted = Object.values(counts).reduce((sum, count) => sum + count, 0);
  for (let pass = 0; pass < limit; pass += 1) {
    const { ready, total } = await round(s, counts);
    if (ready === wanted && total === wanted) return;
  }
  throw new Error(`The spares were not ready in ${limit} passes.`);
};
/** This function gives the count of the lists until the machine operates. */
const listsToOperate = async (s: Stage, name: string): Promise<number> => {
  for (let lists = 1; lists <= 30; lists += 1) {
    if ((await statuses(s))[name] === "operating") return lists;
    s.fake.tick();
  }
  throw new Error(`The machine ${name} did not operate.`);
};
/** This function gives an API that changes the answer of some requests. */
const through = (fake: FakeProxmox, answer: (request: ProxmoxRequest) => ProxmoxAnswer | null): ProxmoxApi => ({
  request: (request, signal) => {
    const own = answer(request);
    return own === null ? fake.api.request(request, signal) : Promise.resolve(own);
  },
});

describe("a spare of the provider", () => {
  it("becomes the machine of a job with no clone, and the job waits for no boot", async () => {
    const cold = stage();
    await make(cold, record("rd-42-1-00000000"));
    const slow = await listsToOperate(cold, "rd-42-1-00000000");

    const s = stage();
    await warm(s, { small: 1 });
    s.fake.tick(TICKS.boot);
    expect(poolVms(s.fake)).toMatchObject([{ status: "running", cores: 2, memory: 2048 }]);
    expect(JSON.parse(poolVms(s.fake)[0]!.description)).toMatchObject({ format: SPARE_DESCRIPTION_FORMAT, size: "small", template: TEMPLATE });
    expect(await s.provider.machines(SIGNAL)).toEqual([]);
    const vmid = poolVms(s.fake)[0]!.vmid;

    await make(s, record("rd-42-1-00000000"));
    const fast = await listsToOperate(s, "rd-42-1-00000000");
    expect(clones(s.fake)).toHaveLength(1);
    expect(fast).toBeLessThan(slow - TICKS.boot);
    expect(s.fake.vm(vmid)).toMatchObject({ name: "rd-42-1-00000000", description: machineDescription(record("rd-42-1-00000000")) });
    expect(s.fake.vm(vmid)?.files.get(MACHINE_FILES.configuration)).toBe(SECRET);
    expect(await s.provider.machines(SIGNAL)).toMatchObject([{ machine: { name: "rd-42-1-00000000" }, status: "operating", spare: true }]);
    // The configuration is in one request only: the write of its file.
    const carriers = s.fake.requests.filter((request) => JSON.stringify(request).includes(SECRET));
    expect(carriers.map((request) => request.parameters["file"])).toEqual([MACHINE_FILES.configuration]);
    expect(s.problems).toEqual([]);

    // The next call makes a new spare, and the machine of the job leaves as each machine.
    await warm(s, { small: 1 });
    expect(poolVms(s.fake)).toHaveLength(2);
    await s.provider.destroy("rd-42-1-00000000", SIGNAL);
    for (let list = 0; list < 10; list += 1) await round(s, { small: 1 });
    expect(await statuses(s)).toEqual({});
    expect(s.fake.vm(vmid)).toBeUndefined();
  });

  it("goes to one job only, and a second job gets a clone", async () => {
    const s = stage();
    await warm(s, { small: 1 });
    await Promise.all([make(s, record("rd-42-1-00000000")), make(s, record("rd-42-1-00000001"), "other")]);
    expect(clones(s.fake)).toHaveLength(2);
    await listsToOperate(s, "rd-42-1-00000001");
    const held = poolVms(s.fake).map((vm) => [vm.name, vm.files.get(MACHINE_FILES.configuration)]);
    expect(held.sort()).toEqual([
      ["rd-42-1-00000000", SECRET],
      ["rd-42-1-00000001", "other"],
    ]);
  });

  it("does not go to a job of a different size", async () => {
    const s = stage({ sizes: { small: SMALL, large: LARGE } });
    await warm(s, { small: 1 });
    await make(s, record("rd-42-1-00000000", "large"));
    expect(clones(s.fake)).toHaveLength(2);
    expect(await s.provider.spares!({ small: 1 }, SIGNAL)).toEqual({ ready: 1, total: 1 });
  });

  it("leaves when Proxmox VE refuses the new name, and the job gets a clone", async () => {
    const fake = stage().fake;
    const s = providerOn(fake, { api: through(fake, (request) => (request.method === "PUT" && request.parameters["name"] !== undefined ? { status: 500, message: "no", data: null } : null)) });
    await warm(s, { small: 1 });
    const spare = poolVms(fake)[0]!.vmid;
    await make(s, record("rd-42-1-00000000"));
    expect(clones(fake)).toHaveLength(2);
    expect(s.problems).toEqual([expect.stringContaining("did not give the spare machine")]);
    await listsToOperate(s, "rd-42-1-00000000");
    expect(fake.vm(spare)).toBeUndefined();
  });

  it("is the machine of its job while the list of the cluster shows its old name", async () => {
    const fake = stage().fake;
    let old: string | null = null;
    const lagging: ProxmoxApi = {
      request: async (request, signal) => {
        const answer = await fake.api.request(request, signal);
        if (request.path !== "/cluster/resources" || old === null) return answer;
        return { ...answer, data: (answer.data as Record<string, unknown>[]).map((row) => (row["name"] === "rd-42-1-00000000" ? { ...row, name: old } : row)) };
      },
    };
    const s = providerOn(fake, { api: lagging });
    await warm(s, { small: 1 });
    old = poolVms(fake)[0]!.name;
    await make(s, record("rd-42-1-00000000"));
    await listsToOperate(s, "rd-42-1-00000000");
    // A process that starts now reads the new name in the configuration of the VM.
    const next = providerOn(fake, { api: lagging });
    expect(await statuses(next)).toEqual({ "rd-42-1-00000000": "operating" });
    await next.provider.destroy("rd-42-1-00000000", SIGNAL);
    for (let list = 0; list < 10; list += 1) await round(next, {});
    expect(poolVms(fake)).toEqual([]);
  });

  it("stays after a new start of the process, and leaves when its size changed", async () => {
    const s = stage();
    await warm(s, { small: 1 });
    const next = providerOn(s.fake);
    expect(await next.provider.machines(SIGNAL)).toEqual([]);
    expect(await next.provider.spares!({ small: 1 }, SIGNAL)).toEqual({ ready: 1, total: 1 });
    expect(clones(s.fake)).toHaveLength(1);

    const old = poolVms(s.fake)[0]!.vmid;
    const changed = providerOn(s.fake, { sizes: { small: { ...SMALL, memory: 4096 } } });
    await changed.provider.machines(SIGNAL);
    expect(await changed.provider.spares!({ small: 1 }, SIGNAL)).toEqual({ ready: 0, total: 1 });
    await warm(changed, { small: 1 });
    expect(poolVms(s.fake)).toMatchObject([{ memory: 4096 }]);
    expect(s.fake.requests.some((request) => request.method === "DELETE" && request.path.endsWith(`/${old}`))).toBe(true);
  });

  it("leaves before the template stops it, and a new spare comes", async () => {
    const s = stage();
    await warm(s, { small: 1 });
    const old = poolVms(s.fake)[0]!.vmid;
    await round(s, { small: 1 }, SPARE_SECONDS);
    await s.provider.machines(SIGNAL);
    expect(await s.provider.spares!({ small: 1 }, SIGNAL)).toEqual({ ready: 0, total: 1 });
    await make(s, record("rd-42-1-00000000"));
    expect(clones(s.fake)).toHaveLength(2);
    await warm(s, { small: 1 });
    expect(s.fake.requests.filter((request) => request.method === "DELETE" && request.path.endsWith(`/${old}`))).toHaveLength(1);
  });

  it("leaves when it stopped itself, or when no spare is wanted", async () => {
    const s = stage();
    await warm(s, { small: 2 });
    s.fake.powerOff(poolVms(s.fake)[0]!.vmid);
    for (let list = 0; list < 4; list += 1) await round(s, {});
    expect(poolVms(s.fake)).toEqual([]);
    expect(await round(s, {})).toEqual({ ready: 0, total: 0 });
  });

  it("gets the address time from the time that its job took it", async () => {
    const s = stage();
    await warm(s, { small: 1 });
    await round(s, { small: 1 }, 600);
    await s.provider.machines(SIGNAL);
    await make(s, record("rd-42-1-00000000"));
    await listsToOperate(s, "rd-42-1-00000000");
    const [shown] = await s.provider.machines(SIGNAL);
    expect(shown?.address).toBeLessThan(60);
  });

  it("waits longer after each failure, and the list of the machines still operates", async () => {
    const fake = stage().fake;
    const s = providerOn(fake, { api: through(fake, (request) => (request.path.endsWith("/clone") ? { status: 500, message: "no space", data: null } : null)) });
    const at: number[] = [];
    for (let call = 0; call < 40; call += 1) {
      const before = s.problems.length;
      await round(s, { small: 1 });
      if (s.problems.length > before) at.push(call);
    }
    expect(at).toEqual([0, 3, 8, 17, 34]);
    expect(await statuses(s)).toEqual({});
  });
});

describe("a size with two templates", () => {
  const SECOND = 9050;
  const sizes = { small: { ...SMALL, secondTemplate: SECOND } };

  it("clones the template with the tag, and the spares of the other template leave", async () => {
    const fake = fakeProxmox({ pool: POOL, templates: [TEMPLATE, SECOND].map((vmid) => ({ vmid, node: NODE, agent: true })), ticks: TICKS });
    let tagged: readonly number[] = [];
    const api: ProxmoxApi = {
      request: async (request, signal) => {
        const answer = await fake.api.request(request, signal);
        if (request.path !== "/cluster/resources") return answer;
        return { ...answer, data: (answer.data as Record<string, unknown>[]).map((row) => (tagged.includes(row["vmid"] as number) ? { ...row, tags: `runner-dispatch;${CURRENT_TEMPLATE_TAG}` } : row)) };
      },
    };
    const s = providerOn(fake, { api, sizes });
    const sources = (): number[] => clones(fake).map((request) => Number(request.path.split("/")[4]));
    await warm(s, { small: 1 });
    expect(sources()).toEqual([TEMPLATE]);
    const old = poolVms(fake)[0]!.vmid;

    tagged = [SECOND];
    await warm(s, { small: 1 });
    await round(s, { small: 1 });
    await warm(s, { small: 1 });
    // The new spare can have the VMID of the old one. Thus the request to delete is the evidence.
    expect(fake.requests.filter((request) => request.method === "DELETE" && request.path.endsWith(`/${old}`))).toHaveLength(1);
    expect(poolVms(fake)).toHaveLength(1);
    expect(sources()).toEqual([TEMPLATE, SECOND]);
    await make(s, record("rd-42-1-00000000"));
    await make(s, record("rd-42-1-00000001"));
    expect(sources()).toEqual([TEMPLATE, SECOND, SECOND]);

    // Between the two tags of a refresh, each of the two templates is good.
    tagged = [TEMPLATE, SECOND];
    await s.provider.machines(SIGNAL);
    await make(s, record("rd-42-1-00000002"));
    expect(sources().at(-1)).toBe(TEMPLATE);
  });

  it("refuses a second template that is not valid, and needs the privileges of the two", () => {
    for (const secondTemplate of [TEMPLATE, 99]) expect(() => stage({ sizes: { small: { ...SMALL, secondTemplate } } })).toThrow(/second template/);
    expect(() => stage({ sizes, vmids: { low: 9040, high: 9060 } })).toThrow(/range of the field vmids/);
    expect(privilegeNeeds({ pool: POOL, sizes }).filter((need) => need.path === `/vms/${SECOND}`).map((need) => need.anyOf)).toEqual([["VM.Audit"], ["VM.Clone"]]);
  });
});

const settings = (over: Partial<DispatchSettings> = {}): DispatchSettings => ({ prefix: "rd", capacity: 2, sizes: ["small"], standard: "small", spares: { small: 1 }, ...over });

interface Flow {
  readonly fake: FakeProxmox;
  readonly problems: string[];
  stop: boolean;
  grant: number;
  turn(): Promise<PassReport>;
  /** This method adds a run with jobs of 4 seconds. */
  jobs(runId: number, count: number): void;
}

/** This function makes a dispatcher with the source of a fake world and the provider on a fake Proxmox VE. */
const flow = (own: DispatchSettings, more: Partial<DispatcherOptions<AbortSignal>> = {}, over: Partial<ProxmoxProviderOptions> = {}): Flow => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  const s = stage(over);
  const dispatcher = createDispatcher<AbortSignal>({
    rules: RULES,
    times: { make: 60, register: 60, idle: 30, job: 600, retry: 5, retryMax: 40, pass: 10 },
    settings: own,
    source: world.source,
    provider: s.provider,
    now: () => clock.now(),
    suffix: countingSuffix(),
    stopped: () => made.stop,
    ...more,
  });
  const made: Flow = {
    fake: s.fake,
    problems: s.problems,
    stop: false,
    grant: 0,
    jobs(runId, count) {
      world.addRun(
        { repository: "octo/app", runId, runAttempt: 1, event: "push", headRepository: "octo/app", actor: "octo", triggeringActor: "octo" },
        Array.from({ length: count }, () => ({ labels: [`run-${runId}-1`], duration: 4000 })),
      );
    },
    async turn() {
      const report = await dispatcher.pass(new AbortController().signal);
      await clock.advance(1000);
      s.fake.tick();
      return report;
    },
  };
  return made;
};
const last = async (at: Flow, turns: number): Promise<PassReport> => {
  let report = await at.turn();
  for (let turn = 1; turn < turns; turn += 1) report = await at.turn();
  return report;
};

describe("a dispatcher with spares", () => {
  it("keeps a spare ready, and gives it to the next job", async () => {
    const at = flow(settings());
    expect((await last(at, 8)).spares).toEqual({ wanted: 1, ready: 1, total: 1, machines: [] });
    at.jobs(100, 1);
    const report = await at.turn();
    expect(report.made).toHaveLength(1);
    // The pass asks for the next spare in the slot that is still free.
    expect(clones(at.fake)).toHaveLength(2);
    expect((await at.turn()).spares).toMatchObject({ wanted: 1, machines: [report.made[0]!.name] });
  });

  it("gives the slots to the jobs first, and it stops the spares with the stop switch", async () => {
    const at = flow(settings());
    await last(at, 8);
    at.jobs(100, 2);
    expect((await last(at, 3)).spares).toMatchObject({ wanted: 0, ready: 0, total: 0 });

    const quiet = flow(settings());
    await last(quiet, 8);
    quiet.stop = true;
    expect((await last(quiet, 5)).spares).toEqual({ wanted: 0, ready: 0, total: 0, machines: [] });
    expect(poolVms(quiet.fake)).toEqual([]);
  });

  it("follows the grant of the host, and counts each spare as a used slot", async () => {
    const at: Flow = flow(settings(), { slots: () => ({ format: SLOT_GRANT_FORMAT, epoch: 1, seq: at.grant + 1, slots: at.grant }) });
    expect((await last(at, 3)).spares).toMatchObject({ wanted: 0, total: 0 });
    at.grant = 1;
    expect(await last(at, 8)).toMatchObject({ spares: { wanted: 1, ready: 1 }, slots: { used: 1 } });
  });

  it("tells a failure of the spares in the report, and the pass goes on", async () => {
    const good = stage().provider;
    const at = flow(settings(), { provider: { machines: good.machines, make: good.make, destroy: good.destroy, spares: () => Promise.reject(new Error("no spares")) } });
    at.jobs(100, 1);
    const report = await at.turn();
    expect(report.failures).toEqual([{ request: "spares", target: "", text: expect.stringContaining("no spares") }]);
    expect(report.made).toHaveLength(1);
  });

  it("refuses spares with a provider that has none, and shows no spares without the field", async () => {
    const { machines, make: make_, destroy } = stage().provider;
    expect(() => flow(settings(), { provider: { machines, make: make_, destroy } })).toThrow(/no method spares/);
    const { spares: _, ...plain } = settings();
    const at = flow(plain);
    at.jobs(100, 1);
    expect(await last(at, 5)).not.toHaveProperty("spares");
    expect(clones(at.fake)).toHaveLength(1);
  });

  it("clones a spare only into a free slot, and ends with the spares of the settings", async () => {
    type Step = { readonly kind: "jobs"; readonly count: number } | { readonly kind: "turn"; readonly count: number } | { readonly kind: "stop"; readonly on: boolean } | { readonly kind: "fail"; readonly task: "clone" | "start" | "stop" | "delete" } | { readonly kind: "off" };
    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.integer({ min: 1, max: 3 }).map((count) => ({ kind: "jobs" as const, count })),
      fc.integer({ min: 1, max: 8 }).map((count) => ({ kind: "turn" as const, count })),
      fc.boolean().map((on) => ({ kind: "stop" as const, on })),
      fc.constantFrom("clone" as const, "start" as const, "stop" as const, "delete" as const).map((task) => ({ kind: "fail" as const, task })),
      fc.constant({ kind: "off" as const }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 20 }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }), async (steps, capacity, count) => {
        const small = Math.min(capacity, count);
        const at = flow(settings({ capacity, spares: { small } }));
        const turn = async (): Promise<PassReport> => {
          const before = clones(at.fake).length;
          const report = await at.turn();
          const added = clones(at.fake).slice(before).filter((request) => String(request.parameters["name"]).startsWith("spare-"));
          if (added.length > 0) expect(report.lives.length + report.spares!.total).toBeLessThanOrEqual(capacity);
          expect(at.fake.requests.filter((request) => request.method !== "GET" && request.path.includes(`/${TEMPLATE}`)).every((request) => request.path.endsWith("/clone"))).toBe(true);
          return report;
        };
        let runId = 100;
        for (const each of steps) {
          if (each.kind === "jobs") at.jobs((runId += 1), each.count);
          if (each.kind === "turn") for (let n = 0; n < each.count; n += 1) await turn();
          if (each.kind === "stop") at.stop = each.on;
          if (each.kind === "fail") at.fake.failNext(each.task, "a fault of the test");
          if (each.kind === "off") {
            const vm = poolVms(at.fake).find((one) => one.status === "running");
            if (vm !== undefined) at.fake.powerOff(vm.vmid);
          }
        }
        at.stop = true;
        for (let n = 0; n < 700 && poolVms(at.fake).length > 0; n += 1) await turn();
        expect(poolVms(at.fake)).toEqual([]);
      }),
      { numRuns: 60 },
    );
  });
});
