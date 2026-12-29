import { fakeClock } from "@mark1russell7/algebra/clock";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CLAIM_OUTCOMES, claimSeconds, readClaimAnswer, takeClaim, type Claim, type ClaimAnswer, type ClaimRequest } from "./claims.ts";
import { createDispatcher, type PassReport } from "./dispatcher.ts";
import { longestLife, type MachineTimes } from "./lifecycle.ts";
import type { TrustRules } from "./policy.ts";
import { countingSuffix, fakeWorld } from "./testing.ts";

const REPO = "octo/app";
const RULES: TrustRules = { repositories: [REPO], events: ["push"], actors: ["octo"] };
const TIMES: MachineTimes = { make: 60, register: 60, idle: 30, job: 600, retry: 5, retryMax: 40, pass: 10 };
const TERM = claimSeconds(TIMES);
const ask = (holder: string, jobId = 7, seconds = 100): ClaimRequest => ({ repository: REPO, jobId, holder, seconds });

/** This function makes two dispatchers on two hosts that serve one repository. With `claims`, the two ask one arbiter. */
const stage = ({ claims = true, jobs = 3, capacity = 4 }: { claims?: boolean; jobs?: number; capacity?: number } = {}) => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  world.addRun(
    { repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" },
    Array.from({ length: jobs }, () => ({ labels: ["run-100-1"], duration: 20_000 })),
  );
  const suffix = countingSuffix();
  let book: readonly Claim[] = [];
  let calls = 0;
  const dispatcherOf = (prefix: string) => {
    const link = { up: true, answer: null as unknown };
    const dispatcher = createDispatcher<AbortSignal>({
      rules: RULES,
      times: TIMES,
      settings: { prefix, capacity, sizes: ["small"], standard: "small" },
      source: world.source,
      // Each dispatcher has its own host. Thus it sees only its own machines.
      provider: { ...world.provider, machines: async (signal) => (await world.provider.machines(signal)).filter((each) => each.machine.name.startsWith(`${prefix}-`)) },
      now: () => clock.now(),
      suffix,
      stopped: () => false,
      ...(claims
        ? {
            claim: (request: ClaimRequest): ClaimAnswer => {
              calls += 1;
              if (!link.up) throw new Error("The link is cut.");
              const taken = takeClaim(book, request, clock.now());
              book = taken.book;
              return (link.answer ?? taken.answer) as ClaimAnswer;
            },
          }
        : {}),
    });
    const asked: { readonly jobId: number | undefined; readonly at: number }[] = [];
    const pass = async (): Promise<PassReport> => {
      const report = await dispatcher.pass(new AbortController().signal);
      asked.push(...report.asked.map(({ jobId, at }) => ({ jobId, at })));
      return report;
    };
    return { link, pass, asked, status: () => dispatcher.status() };
  };
  const a = dispatcherOf("rda");
  const b = dispatcherOf("rdb");
  /** This function gives each job id that the two dispatchers asked a machine for. */
  const doubles = (): readonly number[] => a.asked.flatMap(({ jobId }) => (jobId !== undefined && b.asked.some((each) => each.jobId === jobId) ? [jobId] : []));
  return { a, b, clock, doubles, calls: () => calls };
};

describe("takeClaim", () => {
  it("gives a job to the first dispatcher, renews its claim, and gives the job again only after the term", () => {
    const first = takeClaim([], ask("rda"), 0);
    expect(first.answer).toEqual({ granted: true, holder: "rda", seconds: 100 });
    const second = takeClaim(first.book, ask("rdb"), 40_000);
    expect(second.answer).toEqual({ granted: false, holder: "rda", seconds: 60 });
    const again = takeClaim(second.book, ask("rda"), 50_000);
    expect(again.answer).toEqual({ granted: true, holder: "rda", seconds: 100 });
    expect(takeClaim(again.book, ask("rda", 7, 10), 51_000).answer.seconds).toBe(99);
    expect(takeClaim(again.book, ask("rdb"), 149_999).answer.granted).toBe(false);
    const last = takeClaim(again.book, ask("rdb"), 150_000);
    expect(last.answer).toEqual({ granted: true, holder: "rdb", seconds: 100 });
    expect(last.book).toEqual([{ repository: REPO, jobId: 7, holder: "rdb", until: 250_000 }]);
  });

  it("never gives one job to two dispatchers at one time", async () => {
    const step = fc.record({ holder: fc.constantFrom("rda", "rdb", "rdc"), jobId: fc.integer({ min: 1, max: 3 }), seconds: fc.integer({ min: 1, max: 30 }), wait: fc.integer({ min: 0, max: 20_000 }) });
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        let book: readonly Claim[] = [];
        let now = 0;
        const ends = new Map<number, { holder: string; until: number }>();
        for (const { wait, ...request } of steps) {
          now += wait;
          const { answer, book: next } = takeClaim(book, { repository: REPO, ...request }, now);
          book = next;
          const old = ends.get(request.jobId);
          const free = old === undefined || old.until <= now || old.holder === request.holder;
          expect(answer.granted).toBe(free);
          if (answer.granted) ends.set(request.jobId, { holder: request.holder, until: now + answer.seconds * 1000 });
          expect(new Set(book.map((each) => each.jobId)).size).toBe(book.length);
          expect(book.every((each) => each.until > now)).toBe(true);
        }
      }),
    );
  });
});

describe("claimSeconds", () => {
  it("is longer than two lives of a machine with no job", () => {
    expect(TERM * 1000).toBeGreaterThan(2 * longestLife(TIMES).withoutJob);
  });
});

describe("readClaimAnswer", () => {
  it("refuses an answer that a dispatcher cannot trust", () => {
    expect(readClaimAnswer({ granted: true, holder: "rda", seconds: 100, more: 1 }, ask("rda"))).toEqual({ granted: true, holder: "rda", seconds: 100 });
    expect(readClaimAnswer({ granted: false, holder: "rdb", seconds: 0.5 }, ask("rda"))).toEqual({ granted: false, holder: "rdb", seconds: 0.5 });
    for (const value of [
      null,
      "yes",
      {},
      { granted: 1, holder: "rda", seconds: 100 },
      { granted: true, holder: "", seconds: 100 },
      { granted: false, holder: "rdb", seconds: 0 },
      { granted: false, holder: "rdb", seconds: Number.NaN },
      { granted: false, holder: "rdb", seconds: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => readClaimAnswer(value, ask("rda")), JSON.stringify(value)).toThrow("is not a claim");
    }
    expect(() => readClaimAnswer({ granted: true, holder: "rdb", seconds: 100 }, ask("rda"))).toThrow("does not agree");
    expect(() => readClaimAnswer({ granted: false, holder: "rda", seconds: 100 }, ask("rda"))).toThrow("does not agree");
    expect(() => readClaimAnswer({ granted: true, holder: "rda", seconds: 99 }, ask("rda"))).toThrow("shorter term");
  });
});

describe("two dispatchers that serve one repository", () => {
  it("start two machines for one job without claims", async () => {
    const { a, b, doubles } = stage({ claims: false });
    await Promise.all([a.pass(), b.pass()]);
    expect(doubles()).toHaveLength(3);
  });

  it("start one machine for each job with claims, and the refused jobs wait with the reason claim", async () => {
    const { a, b, doubles } = stage();
    const [one, two] = await Promise.all([a.pass(), b.pass()]);
    expect([...one.made, ...two.made]).toHaveLength(3);
    expect(doubles()).toEqual([]);
    const all = [...(one.claims ?? []), ...(two.claims ?? [])];
    expect(all.filter((each) => each.outcome === "granted")).toHaveLength(3);
    expect(all.filter((each) => each.outcome === "refused")).toHaveLength(3);
    expect(all.every((each) => CLAIM_OUTCOMES.includes(each.outcome))).toBe(true);
    const refused = [...one.waits, ...two.waits].filter((each) => each.reason === "claim");
    expect(refused.reduce((sum, each) => sum + each.jobs, 0)).toBe(3);
  });

  it("make no machine without an answer, and make one when the arbiter answers again", async () => {
    const { a, clock } = stage({ jobs: 1 });
    for (const answer of [null, { granted: true, holder: "rdb", seconds: TERM }, { granted: true, holder: "rda", seconds: 1 }]) {
      a.link.up = answer !== null;
      a.link.answer = answer;
      const report = await a.pass();
      expect(report.made).toEqual([]);
      expect(report.failures).toEqual([{ request: "claim", target: expect.any(String), text: expect.any(String) }]);
      expect(report.claims).toEqual([expect.objectContaining({ outcome: "silent", holder: null })]);
      expect(report.waits).toEqual([expect.objectContaining({ jobs: 1, reason: "arbiter" })]);
      expect(a.status().queue).toEqual([expect.objectContaining({ reason: "arbiter", held: false })]);
      await clock.advance(5000);
    }
    a.link.answer = null;
    expect((await a.pass()).made).toHaveLength(1);
  });

  it("give the other jobs to a dispatcher with a small capacity, and do not ask again for a refused job", async () => {
    const { a, b, calls } = stage({ jobs: 3, capacity: 1 });
    expect((await a.pass()).made).toHaveLength(1);
    // The registration of the first dispatcher is not a setting of the second one. Its first request is for the claimed job.
    expect((await b.pass()).made).toEqual([]);
    const next = await b.pass();
    expect(next.made).toHaveLength(1);
    expect(next.waits).toContainEqual(expect.objectContaining({ jobs: 1, reason: "claim" }));
    expect(calls()).toBe(3);
  });

  it("give a job to the other dispatcher after the term of a dispatcher that stopped", async () => {
    const { a, b, clock } = stage({ jobs: 1 });
    // The arbiter gives the claim, and the answer does not come back. Then the first dispatcher stops for ever.
    a.link.answer = {};
    await a.pass();
    expect((await b.pass()).made).toEqual([]);
    await clock.advance(TERM * 1000 - 1);
    expect((await b.pass()).made).toEqual([]);
    await clock.advance(1);
    expect((await b.pass()).made).toHaveLength(1);
  });

  it("never have two machines for one job while the links go up and down", async () => {
    const turn = fc.record({ who: fc.constantFrom("a", "b", "both"), a: fc.boolean(), b: fc.boolean(), wait: fc.integer({ min: 0, max: 8_000 }) });
    await fc.assert(
      fc.property(fc.array(turn, { minLength: 4, maxLength: 16 }), async (turns) => {
        const { a, b, clock, doubles } = stage({ jobs: 4, capacity: 2 });
        for (const each of turns) {
          a.link.up = each.a;
          b.link.up = each.b;
          await Promise.all([...(each.who === "b" ? [] : [a.pass()]), ...(each.who === "a" ? [] : [b.pass()])]);
          await clock.advance(each.wait);
        }
        expect(doubles()).toEqual([]);
      }),
      { numRuns: 60 },
    );
  });
});
