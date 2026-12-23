import { fakeClock } from "@mark1russell7/algebra/clock";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createDispatcher, type PassReport } from "./dispatcher.ts";
import type { MachineTimes } from "./lifecycle.ts";
import type { TrustRules } from "./policy.ts";
import { DISPATCH_CAPACITY_MAX, type DispatchSettings } from "./settings.ts";
import { compareGrant, parseSlotGrant, SLOT_GRANT_FORMAT, SLOT_READS, type SlotGrant } from "./slots.ts";
import { countingSuffix, fakeWorld } from "./testing.ts";

const REPO = "octo/app";
const RULES: TrustRules = { repositories: [REPO], events: ["push"], actors: ["octo"] };
const TIMES: MachineTimes = { make: 60, register: 60, idle: 30, job: 600, retry: 5, retryMax: 40, pass: 10 };
const SETTINGS: DispatchSettings = { prefix: "rd", capacity: 4, sizes: ["small"], standard: "small" };
const grant = (seq: number, slots: number, epoch = 1): SlotGrant => ({ epoch, seq, slots });

/** This function makes a dispatcher that follows a grant, on a fake world with queued jobs. The grant `null` is a silent host. */
const stage = (first: SlotGrant | null, jobs = 8, duration = 20_000) => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  world.addRun(
    { repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" },
    Array.from({ length: jobs }, () => ({ labels: ["run-100-1"], duration })),
  );
  const suffix = countingSuffix();
  const host = { grant: first, machines: true, used: [] as (number | null)[] };
  const create = () =>
    createDispatcher<AbortSignal>({
      rules: RULES,
      times: TIMES,
      settings: SETTINGS,
      source: world.source,
      provider: { ...world.provider, machines: (signal) => (host.machines ? world.provider.machines(signal) : Promise.reject(new Error("The provider is silent."))) },
      now: () => clock.now(),
      suffix,
      stopped: () => false,
      slots: (_signal, used) => {
        host.used.push(used);
        if (host.grant === null) throw new Error("The host is silent.");
        return host.grant;
      },
    });
  let dispatcher = create();
  return {
    host,
    status: () => dispatcher.status().slots,
    restart: () => {
      dispatcher = create();
    },
    turn: async (): Promise<PassReport> => {
      const report = await dispatcher.pass(new AbortController().signal);
      await clock.advance(5000);
      return report;
    },
  };
};

describe("parseSlotGrant", () => {
  it("reads a grant, and names each field that is not valid", () => {
    expect(parseSlotGrant({ format: SLOT_GRANT_FORMAT, epoch: 3, seq: 0, slots: 2 })).toEqual({ ok: true, grant: { epoch: 3, seq: 0, slots: 2 } });
    for (const value of [null, [], "4", 4]) expect(parseSlotGrant(value)).toEqual({ ok: false, problems: ["The grant is not an object."] });
    const read = parseSlotGrant({ format: "other/1", epoch: -1, seq: 1.5, slots: DISPATCH_CAPACITY_MAX + 1, more: 1 });
    expect(read.ok ? [] : read.problems).toEqual([
      'The field format is not "slot-grant/1".',
      'The grant has the unknown field "more".',
      expect.stringMatching(/^The field epoch /),
      expect.stringMatching(/^The field seq /),
      expect.stringMatching(/^The field slots /),
    ]);
  });
});

describe("compareGrant", () => {
  it.each([
    [null, grant(0, 1), "new"],
    [grant(4, 2), grant(5, 1), "new"],
    [grant(4, 2), grant(0, 1, 2), "new"],
    [grant(4, 2), grant(4, 2), "same"],
    [grant(4, 2), grant(4, 3), "old"],
    [grant(4, 2), grant(3, 9), "old"],
    [grant(4, 2, 2), grant(9, 9, 1), "old"],
  ] as const)("compares %j with %j as %s", (held, next, read) => {
    expect(compareGrant(held, next)).toBe(read);
    expect(SLOT_READS).toContain(read);
  });
});

describe("a dispatcher that follows a grant", () => {
  it("makes a machine only in a granted slot, and the capacity stays a limit", async () => {
    const small = await stage(grant(1, 2)).turn();
    expect(small.made).toHaveLength(2);
    expect(small.waits).toEqual([expect.objectContaining({ jobs: 6, reason: "slots" })]);
    const large = await stage(grant(1, 9)).turn();
    expect(large.made).toHaveLength(SETTINGS.capacity);
    expect(large.waits).toEqual([expect.objectContaining({ jobs: 4, reason: "capacity" })]);
  });

  it("starts no machine in a slot that it gave back, and tells the host when the slot is free", async () => {
    const at = stage(grant(1, 3));
    expect((await at.turn()).made).toHaveLength(3);
    expect(at.status()).toEqual({ grant: grant(1, 3), used: 3 });
    at.host.grant = grant(2, 1);
    const used: number[] = [];
    for (let pass = 0; pass < 16; pass += 1) {
      const report = await at.turn();
      expect(report.slots).toMatchObject({ grant: grant(2, 1), error: null });
      if (report.made.length > 0) expect(report.lives.length).toBeLessThanOrEqual(1);
      used.push(at.status()?.used ?? -1);
    }
    // The three machines end their work. Then only one slot is in use, and it gets new machines.
    expect(used[0]).toBe(3);
    expect(Math.max(...used.slice(-6))).toBe(1);
  });

  it("keeps its slots and takes no more while the host is silent", async () => {
    const at = stage(grant(1, 2));
    await at.turn();
    at.host.grant = null;
    let made = 0;
    for (let pass = 0; pass < 12; pass += 1) {
      const report = await at.turn();
      expect(report.slots).toMatchObject({ read: "silent", grant: grant(1, 2), error: expect.stringContaining("The host is silent.") });
      expect(report.failures).toEqual([]);
      expect(report.lives.length).toBeLessThanOrEqual(2);
      made += report.made.length;
    }
    expect(made).toBeGreaterThan(0);
  });

  it("makes no machine before its first grant, also after a new start with machines", async () => {
    const at = stage(null);
    const none = await at.turn();
    expect(none.made).toEqual([]);
    expect(none.waits).toEqual([expect.objectContaining({ jobs: 8, reason: "slots" })]);
    expect(at.status()).toEqual({ grant: null, used: 0 });
    at.host.grant = grant(1, 2);
    await at.turn();
    at.host.grant = null;
    at.host.machines = false;
    at.restart();
    await at.turn();
    // The provider gave no list. Thus the dispatcher does not tell that no slot is in use.
    expect(at.status()).toEqual({ grant: null, used: null });
    at.host.machines = true;
    const again = await at.turn();
    expect(again.adopted).toHaveLength(2);
    expect(again.made).toEqual([]);
    expect(at.status()).toEqual({ grant: null, used: 2 });
  });

  it("does not follow an old grant or a grant that is not valid, and tells why", async () => {
    const at = stage(grant(5, 1));
    await at.turn();
    at.host.grant = grant(4, 4);
    expect((await at.turn()).slots).toMatchObject({ read: "old", grant: grant(5, 1), error: expect.stringContaining("1.4 of 4 slots is not newer") });
    at.host.grant = grant(6, Number.NaN);
    expect((await at.turn()).slots).toMatchObject({ read: "silent", grant: grant(5, 1), error: expect.stringContaining("slots") });
  });

  it("has no more machines than the newest grant after a pass that makes one, for each sequence of grants and silences", async () => {
    const event = fc.oneof(
      fc.record({ epoch: fc.integer({ min: 1, max: 3 }), seq: fc.integer({ min: 0, max: 5 }), slots: fc.integer({ min: 0, max: 5 }) }),
      fc.constant(null),
      fc.constant("restart" as const),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 12 }), async (events) => {
        const at = stage(null, 12, 8_000);
        let newest: SlotGrant | null = null;
        for (const each of events) {
          if (each === "restart") {
            at.restart();
            newest = null;
          } else at.host.grant = each;
          const shown = at.host.grant;
          if (shown !== null && (newest === null || shown.epoch > newest.epoch || (shown.epoch === newest.epoch && shown.seq > newest.seq))) newest = shown;
          const report = await at.turn();
          if (report.made.length > 0) expect(report.lives.length).toBeLessThanOrEqual(newest?.slots ?? 0);
          expect(report.slots?.grant ?? null).toEqual(newest);
        }
      }),
      { numRuns: 60, seed: 197 },
    );
  });
});

describe("a dispatcher with no grant function", () => {
  it("has no slots in its report and in its status", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const dispatcher = createDispatcher<AbortSignal>({
      rules: RULES,
      times: TIMES,
      settings: SETTINGS,
      source: world.source,
      provider: world.provider,
      now: () => clock.now(),
      suffix: countingSuffix(),
      stopped: () => false,
    });
    expect(await dispatcher.pass(new AbortController().signal)).not.toHaveProperty("slots");
    expect(dispatcher.status()).not.toHaveProperty("slots");
  });
});

describe("the count of the machines for the host", () => {
  it("has the machines of the last life after a restart, and is null without a list", async () => {
    const at = stage(grant(1, 3));
    await at.turn();
    await at.turn();
    at.restart();
    await at.turn();
    at.host.machines = false;
    await at.turn();
    expect(at.host.used).toEqual([0, 3, 3, null]);
  });
});
