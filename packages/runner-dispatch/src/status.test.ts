import { fakeClock } from "@mark1russell7/algebra/clock";
import { seedOf } from "@mark1russell7/rigor-generators";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createDispatcher, type Dispatcher } from "./dispatcher.ts";
import type { MachineTimes } from "./lifecycle.ts";
import { decide, type TrustRules } from "./policy.ts";
import { sameName, type RunRecord } from "./records.ts";
import type { DispatchSettings } from "./settings.ts";
import { admissionOf, DISPATCH_STATUS_FORMAT, HELD_REASONS, statusOf } from "./status.ts";
import { countingSuffix, fakeWorld, type FakeWorld } from "./testing.ts";

const REPO = "octo/app";
const RULES: TrustRules = { repositories: ["Octo/App"], events: ["push", "pull_request"], actors: ["Octo", "helper"] };
const TIMES: MachineTimes = { make: 60, register: 60, idle: 30, job: 600, retry: 5, retryMax: 40, pass: 10 };
const SETTINGS: DispatchSettings = { prefix: "rd", capacity: 1, sizes: ["small"], standard: "small" };
const SEED = seedOf("runner-dispatch/status");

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
const FORK: Partial<RunRecord> = { event: "pull_request", headRepository: "evil/app", actor: "evil", triggeringActor: "evil" };

interface Bench {
  readonly world: FakeWorld;
  readonly dispatcher: Dispatcher<AbortSignal>;
  turn(ms?: number): Promise<void>;
}

const bench = (settings: DispatchSettings = SETTINGS): Bench => {
  const clock = fakeClock(0);
  const signal = new AbortController().signal;
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  const dispatcher = createDispatcher<AbortSignal>({
    rules: RULES,
    times: TIMES,
    settings,
    source: world.source,
    provider: world.provider,
    now: () => clock.now(),
    suffix: countingSuffix(),
    stopped: () => false,
  });
  return {
    world,
    dispatcher,
    async turn(ms = 5000): Promise<void> {
      await dispatcher.pass(signal);
      await clock.advance(ms);
    },
  };
};

describe("admissionOf", () => {
  it("gives the entries of the rules that admit a trusted run, as the rules write them", () => {
    expect(admissionOf(RULES, runRecord(1, { triggeringActor: "HELPER" }))).toEqual({
      trusted: true,
      repository: "Octo/App",
      event: "push",
      actor: "Octo",
      triggeringActor: "helper",
    });
  });

  it("gives each rule that refuses a run from a fork", () => {
    const admission = admissionOf(RULES, runRecord(1, FORK));
    expect(admission.trusted).toBe(false);
    expect(admission).toEqual({ trusted: false, refusals: decide(RULES, runRecord(1, FORK)).refusals });
  });

  it("admits a run exactly when the policy trusts it, and each entry is in the rules with the name of the run", async () => {
    const name = fc.constantFrom("octo", "Octo", "helper", "evil", "octo/app", "OCTO/APP", "evil/app", "");
    const runs = fc.record({
      repository: name,
      runId: fc.integer({ min: 1, max: 5 }),
      runAttempt: fc.integer({ min: 1, max: 3 }),
      event: fc.constantFrom("push", "pull_request", "pull_request_target", "schedule"),
      headRepository: fc.option(name, { nil: null }),
      actor: name,
      triggeringActor: name,
    });
    await fc.assert(
      fc.property(runs, (run) => {
        const admission = admissionOf(RULES, run);
        expect(admission.trusted).toBe(decide(RULES, run).trusted);
        if (!admission.trusted) return;
        expect(RULES.repositories).toContain(admission.repository);
        expect(sameName(admission.repository, run.repository)).toBe(true);
        expect(RULES.events).toContain(admission.event);
        expect(RULES.actors).toContain(admission.actor);
        expect(sameName(admission.actor, run.actor)).toBe(true);
        expect(RULES.actors).toContain(admission.triggeringActor);
        expect(sameName(admission.triggeringActor, run.triggeringActor)).toBe(true);
      }),
      { numRuns: 1000, seed: SEED },
    );
  });
});

describe("statusOf", () => {
  it("gives no runner and no queue before the first pass", () => {
    expect(bench().dispatcher.status()).toEqual({ format: DISPATCH_STATUS_FORMAT, at: null, stopped: null, capacity: SETTINGS.capacity, runners: [], queue: [] });
  });

  it("holds only the reasons that need a change by a person", () => {
    expect([...HELD_REASONS].sort()).toEqual(["label", "stop", "trust"]);
  });
});

describe("the status of a dispatcher on a fake world", () => {
  it("shows the runner of a trusted run with its job and its rule, a held run from a fork and a run that waits for capacity", async () => {
    const at = bench();
    const [own] = at.world.addRun(runRecord(100), [{ labels: ["run-100-1"], duration: 60_000 }]);
    const [next] = at.world.addRun(runRecord(101, { actor: "helper", triggeringActor: "helper" }), [{ labels: ["run-101-1"], duration: 1000 }]);
    const [fork] = at.world.addRun(runRecord(102, FORK), [{ labels: ["run-102-1"], duration: 1000 }]);

    await at.turn();
    const first = at.dispatcher.status();
    expect(first.at).toBe(0);
    expect(first.stopped).toBe(false);
    expect(first.runners).toEqual([
      {
        machine: "rd-100-1-00000000",
        size: "small",
        state: "asked",
        since: 0,
        run: { repository: REPO, runId: 100, runAttempt: 1 },
        job: null,
        trust: { trusted: true, repository: "Octo/App", event: "push", actor: "Octo", triggeringActor: "Octo" },
      },
    ]);
    const byRun = new Map(first.queue.map((each) => [each.run.runId, each]));
    expect(byRun.get(101)).toMatchObject({ jobs: 1, queued: [next], reason: "capacity", held: false });
    expect(byRun.get(101)?.trust).toMatchObject({ trusted: true, actor: "helper" });
    expect(byRun.get(102)).toMatchObject({ jobs: 1, queued: [fork], reason: "trust", held: true });
    expect(byRun.get(102)?.trust?.trusted).toBe(false);
    expect(first.queue).toHaveLength(2);

    // The machine operates after 2 s, and its runner connects 1 s later. The next pass sees the job of the runner.
    await at.turn();
    const second = at.dispatcher.status();
    expect(second.runners).toHaveLength(1);
    expect(second.runners[0]?.job).toEqual({ jobId: own, status: "in_progress" });
    expect(second.runners[0]?.state).toBe("busy");
  });

  it("changes nothing: a status call sends no request, and the memory and the world stay the same", async () => {
    const at = bench();
    at.world.addRun(runRecord(100), [{ labels: ["run-100-1"], duration: 60_000 }]);
    await at.turn();
    await at.turn();
    const state = at.dispatcher.state();
    const events = at.world.events().length;
    const machines = at.world.machines();
    const one = at.dispatcher.status();
    const two = at.dispatcher.status();
    expect(two).toEqual(one);
    expect(at.dispatcher.state()).toBe(state);
    expect(at.world.events()).toHaveLength(events);
    expect(at.world.machines()).toEqual(machines);
  });

  it("agrees with the world at each pass: a runner has only a job of its runner and of a trusted run, and a held run of the trust rule is not admitted", async () => {
    const plans = fc.array(
      fc.record({ fork: fc.boolean(), jobs: fc.integer({ min: 1, max: 3 }), duration: fc.integer({ min: 1000, max: 30_000 }) }),
      { minLength: 1, maxLength: 5 },
    );
    await fc.assert(
      fc.property(plans, fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 12 }), async (runs, capacity, passes) => {
        const at = bench({ ...SETTINGS, capacity });
        runs.forEach((each, index) => {
          const runId = 200 + index;
          at.world.addRun(
            runRecord(runId, each.fork ? FORK : {}),
            Array.from({ length: each.jobs }, () => ({ labels: [`run-${runId}-1`], duration: each.duration })),
          );
        });
        for (let pass = 0; pass < passes; pass += 1) {
          await at.turn(2000);
          const status = at.dispatcher.status();
          expect(status.capacity).toBe(capacity);
          expect(status.runners.map((each) => each.machine)).toEqual(at.dispatcher.state().lives.map((each) => each.machine.name));
          for (const runner of status.runners) {
            expect(runner.trust?.trusted ?? true).toBe(true);
            if (runner.job === null) continue;
            const job = at.world.jobs().find((each) => each.jobId === runner.job?.jobId);
            expect(job?.runner).toBe(runner.machine);
            expect(job?.runId).toBe(runner.run.runId);
          }
          for (const entry of status.queue) {
            expect(entry.held).toBe(HELD_REASONS.includes(entry.reason));
            if (entry.reason === "trust") expect(entry.trust?.trusted).toBe(false);
            else expect(entry.trust?.trusted).toBe(true);
            expect(entry.jobs).toBeLessThanOrEqual(entry.queued.length);
          }
        }
      }),
      { numRuns: 100, seed: SEED },
    );
  });
});

describe("statusOf as a function", () => {
  it("gives a trust of null for a run that the last pass did not see", () => {
    const status = statusOf({
      rules: RULES,
      state: {
        lives: [{ machine: { name: "rd-9-1-00000000", size: "small", repository: REPO, runId: 9, runAttempt: 1 }, life: { state: "made", at: 5, fired: 0 } }],
        failures: [],
      },
      last: null,
    });
    expect(status.runners[0]).toMatchObject({ machine: "rd-9-1-00000000", state: "made", since: 5, job: null, trust: null });
  });
});
