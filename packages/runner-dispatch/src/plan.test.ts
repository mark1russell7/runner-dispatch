import { replay, type Transition } from "@mark1russell7/algebra/replay";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseFirstList } from "./first-list.ts";
import { MACHINE_LIFECYCLE, MACHINE_STATES, type MachineEvent, type MachineState, type MachineTimes } from "./lifecycle.ts";
import {
  EMPTY_STATE,
  noteStep,
  plan,
  type DispatchConfig,
  type DispatchLife,
  type DispatchState,
  type LifeStep,
  type Observation,
  type Plan,
  type RunFailures,
} from "./plan.ts";
import { decide, type TrustRules } from "./policy.ts";
import type { JobStatus, MachineStatus, ProviderMachine, SourceJob, SourceRun, SourceRunner } from "./ports.ts";
import { runLabel, type MachineRecord, type RunKey, type RunRecord } from "./records.ts";
import { parseMachineName, sizeOfLabels, type DispatchSettings } from "./settings.ts";

const REPO = "octo/app";
const RULES: TrustRules = { repositories: [REPO], events: ["push"], actors: ["octo"] };
const TIMES: MachineTimes = { make: 60, register: 60, idle: 30, job: 600, retry: 5, retryMax: 40, pass: 10 };
const SETTINGS: DispatchSettings = { prefix: "rd", capacity: 4, sizes: ["small", "large"], standard: "small" };
const CONFIG: DispatchConfig = { rules: RULES, times: TIMES, settings: SETTINGS };
const KEY: RunKey = { repository: REPO, runId: 100, runAttempt: 1 };
/** This name is a second repository. It is after the name `REPO` in the sequence of the names. */
const OTHER = "octo/base";

const runRecord = (runId = 100, over: Partial<RunRecord> = {}): RunRecord => ({
  repository: REPO,
  runId,
  runAttempt: 1,
  event: "push",
  headRepository: REPO,
  actor: "octo",
  triggeringActor: "octo",
  ...over,
});
const job = (status: JobStatus, over: Partial<SourceJob> = {}): SourceJob => {
  const runId = over.runId ?? 100;
  return { repository: REPO, jobId: 1, runId, runAttempt: 1, labels: [`run-${runId}-1`], status, runner: null, ...over };
};
const run = (jobs: readonly SourceJob[], runId = 100, over: Partial<RunRecord> = {}): SourceRun => ({ run: runRecord(runId, over), jobs });
/** This function gives a run whose list of jobs was partial. */
const partialRun = (jobs: readonly SourceJob[]): SourceRun => ({ ...run(jobs), partial: true });
const runner = (name: string, over: Partial<SourceRunner> = {}): SourceRunner => ({ runnerId: 7, name, online: false, busy: false, ...over });
const record = (name: string, over: Partial<MachineRecord> = {}): MachineRecord => ({ name, size: "small", repository: REPO, runId: 100, runAttempt: 1, ...over });
const life = (name: string, state: MachineState, at = 0, over: Partial<MachineRecord> = {}): DispatchLife => ({
  machine: record(name, over),
  life: { state, at, fired: 0 },
});
const listed = (name: string, status: MachineStatus = "operating", over: Partial<MachineRecord> = {}): ProviderMachine => ({
  machine: record(name, over),
  status,
});
const memory = (...lives: DispatchLife[]): DispatchState => ({ lives, failures: [] });

interface Facts {
  readonly now?: number;
  readonly stopped?: boolean | null;
  readonly runs?: readonly SourceRun[] | null;
  readonly runners?: readonly SourceRunner[];
  readonly machines?: readonly ProviderMachine[] | null;
}
/** This function gives the facts of a pass for the one served repository. Runs that are `null` give a view that is not known. */
const seen = (facts: Facts = {}): Observation => ({
  now: facts.now ?? 0,
  stopped: facts.stopped === undefined ? false : facts.stopped,
  views: [{ repository: REPO, view: facts.runs === null ? null : { runs: facts.runs ?? [], runners: facts.runners ?? [] } }],
  machines: facts.machines === undefined ? [] : facts.machines,
});
const A = "rd-100-1-0000000a";
const B = "rd-100-1-0000000b";
const C = "rd-100-1-0000000c";
const events = (result: Plan): readonly (readonly [string, MachineEvent])[] => result.steps.map((step) => [step.machine, step.on]);
const states = (result: Plan): Readonly<Record<string, MachineState>> =>
  Object.fromEntries(result.state.lives.map((each) => [each.machine.name, each.life.state]));

describe("plan: the requests for machines", () => {
  it("asks for nothing when the source has no run", () => {
    expect(plan(EMPTY_STATE, seen(), CONFIG)).toEqual({ state: { lives: [], failures: [] }, steps: [], adopted: [], destroys: [], removals: [], makes: [], waits: [], wanted: [] });
  });

  it("asks for one machine for each queued job that names the run label", () => {
    const jobs = [job("queued", { jobId: 1 }), job("queued", { jobId: 2 }), job("in_progress", { jobId: 3, runner: "other" }), job("completed", { jobId: 4 })];
    const result = plan(EMPTY_STATE, seen({ runs: [run(jobs)] }), CONFIG);
    expect(result.makes).toEqual([
      { run: KEY, size: "small", jobId: 1 },
      { run: KEY, size: "small", jobId: 2 },
    ]);
    expect(result.waits).toEqual([]);
  });

  it("does not count a machine of the run that waits for a job two times", () => {
    const jobs = [job("queued", { jobId: 1 }), job("queued", { jobId: 2 }), job("queued", { jobId: 3 })];
    const lives = [life(A, "asked"), life(B, "made"), life(C, "busy")];
    const machines = [listed(A, "making"), listed(B), listed(C)];
    const runners = [runner(A, { runnerId: 5 }), runner(B, { runnerId: 6 }), runner(C, { online: true, busy: true })];
    const result = plan(memory(...lives), seen({ runs: [run(jobs)], machines, runners }), CONFIG);
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 3 }]);
    expect(result.steps).toEqual([]);
  });

  it("gives each job the size that its labels name, in the sequence of the settings", () => {
    const jobs = [job("queued", { jobId: 1, labels: ["run-100-1", "large"] }), job("queued", { jobId: 2 }), job("queued", { jobId: 3, labels: ["small", "run-100-1"] })];
    expect(plan(EMPTY_STATE, seen({ runs: [run(jobs)] }), CONFIG).makes).toEqual([
      { run: KEY, size: "small", jobId: 2 },
      { run: KEY, size: "large", jobId: 1 },
      { run: KEY, size: "small", jobId: 3 },
    ]);
  });

  it("makes no machine for a job that does not name the label of its run", () => {
    const jobs = [job("queued", { labels: ["self-hosted"] }), job("queued", { jobId: 2, labels: ["run-101-1"] }), job("queued", { jobId: 3, labels: ["small"] })];
    const result = plan(EMPTY_STATE, seen({ runs: [run(jobs)] }), CONFIG);
    expect(result.makes).toEqual([]);
    expect(result.waits).toEqual([]);
  });

  it("makes no machine for a job that names a label that the dispatcher does not serve, and tells the reason", () => {
    const jobs = [job("queued", { labels: ["run-100-1", "gpu"] }), job("queued", { jobId: 2 })];
    const result = plan(EMPTY_STATE, seen({ runs: [run(jobs)] }), CONFIG);
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 2 }]);
    expect(result.waits).toEqual([{ run: KEY, jobs: 1, reason: "label", text: "The job names a label that is not the run label or a size of the settings." }]);
  });

  it("makes no machine for a run that the policy does not trust, and gives each refusal", () => {
    const fork = run([job("queued")], 100, { event: "pull_request", headRepository: "evil/app", actor: "evil", triggeringActor: "evil" });
    const result = plan(EMPTY_STATE, seen({ runs: [fork] }), CONFIG);
    expect(result.makes).toEqual([]);
    expect(result.waits).toEqual([{ run: KEY, jobs: 1, reason: "trust", text: decide(RULES, fork.run).refusals.map((each) => each.text).join(" ") }]);
    expect(decide(RULES, fork.run).refusals.map((each) => each.rule)).toEqual(["event", "head-repository", "actor", "triggering-actor"]);
  });

  it("makes no machine for a job of a trusted run that a run that is not trusted shows", () => {
    // A fork writes the label of a trusted run. The job stays a job of the run of the fork, and that run is not trusted.
    const fork = run([job("queued", { runId: 200, labels: ["run-100-1"] })], 200, { actor: "evil", triggeringActor: "evil" });
    const result = plan(EMPTY_STATE, seen({ runs: [fork] }), CONFIG);
    expect(result.makes).toEqual([]);
    expect(result.waits).toEqual([]);
  });

  it("does not count a job that names a different run than the run that shows it", () => {
    const mixed = run([job("queued", { runId: 200, labels: ["run-100-1"] })], 100);
    expect(plan(EMPTY_STATE, seen({ runs: [mixed] }), CONFIG).makes).toEqual([]);
  });

  it("ignores a run with an id that is not valid, and a run of a different repository in the view", () => {
    const zero = run([job("queued", { runId: 0, labels: ["run-0-1"] })], 0);
    const other = run([job("queued", { repository: "octo/other" })], 100, { repository: "octo/other", headRepository: "octo/other" });
    const result = plan(EMPTY_STATE, seen({ runs: [zero, other] }), CONFIG);
    expect(result.makes).toEqual([]);
    expect(result.waits).toEqual([]);
  });

  it("counts a run that the view shows two times only one time", () => {
    const twice = [run([job("queued")]), run([job("queued")])];
    expect(plan(EMPTY_STATE, seen({ runs: twice }), CONFIG).makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
  });

  for (const [name, facts, reason, text] of [
    ["the stop switch is on", { stopped: true }, "stop", "The stop switch is on, or the dispatcher cannot read it."],
    ["the dispatcher cannot read the stop switch", { stopped: null }, "stop", "The stop switch is on, or the dispatcher cannot read it."],
    ["the provider gave no list", { machines: null }, "provider", "The provider gave no list of its machines."],
  ] as const) {
    it(`makes no machine when ${name}`, () => {
      const result = plan(EMPTY_STATE, seen({ runs: [run([job("queued"), job("queued", { jobId: 2 })])], ...facts }), CONFIG);
      expect(result.makes).toEqual([]);
      expect(result.waits).toEqual([{ run: KEY, jobs: 2, reason, text }]);
    });
  }

  it("makes no machine for a repository whose view is not known", () => {
    const result = plan(EMPTY_STATE, seen({ runs: null }), CONFIG);
    expect(result.makes).toEqual([]);
    expect(result.waits).toEqual([]);
  });

  it("gives the machines to the runs in turn, the oldest run first, to the capacity", () => {
    const three = (runId: number): SourceRun => run([1, 2, 3].map((jobId) => job("queued", { jobId, runId })), runId);
    const result = plan(EMPTY_STATE, seen({ runs: [three(102), three(100), three(101)] }), CONFIG);
    expect(result.makes.map((each) => each.run.runId)).toEqual([100, 101, 102, 100]);
    const text = "The dispatcher has its largest count of machines.";
    expect(result.waits).toEqual([
      { run: { ...KEY, runId: 100 }, jobs: 1, reason: "capacity", text },
      { run: { ...KEY, runId: 101 }, jobs: 2, reason: "capacity", text },
      { run: { ...KEY, runId: 102 }, jobs: 2, reason: "capacity", text },
    ]);
  });

  it("counts each machine that is not destroyed in the capacity, also a machine in the state done", () => {
    const lives = [life(A, "done"), life(B, "busy"), life(C, "registered", 0, { runId: 300 })];
    const machines = [listed(A), listed(B), listed(C, "operating", { runId: 300 })];
    const runs = [run([job("queued"), job("queued", { jobId: 2 }), job("in_progress", { jobId: 3, runner: B })]), run([job("queued", { runId: 300 })], 300)];
    const runners = [runner(B, { online: true, busy: true }), runner(C, { online: true })];
    const result = plan(memory(...lives), seen({ runs, machines, runners }), CONFIG);
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
    expect(result.waits).toEqual([{ run: KEY, jobs: 1, reason: "capacity", text: "The dispatcher has its largest count of machines." }]);
  });

  it("frees the capacity in the pass that sees that a machine is not there", () => {
    const settings: DispatchSettings = { ...SETTINGS, capacity: 1 };
    const result = plan(memory(life(A, "done")), seen({ runs: [run([job("queued")])], machines: [] }), { ...CONFIG, settings });
    expect(events(result)).toEqual([[A, "provider.destroyed"]]);
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
    expect(result.state.lives).toEqual([]);
  });

  it("gives a machine to the oldest try of a run first", () => {
    const settings: DispatchSettings = { ...SETTINGS, capacity: 1 };
    const second = run([job("queued", { runAttempt: 2, labels: ["run-100-2"] })], 100, { runAttempt: 2 });
    const result = plan(EMPTY_STATE, seen({ runs: [second, run([job("queued")])] }), { ...CONFIG, settings });
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
    expect(result.waits).toEqual([{ run: { ...KEY, runAttempt: 2 }, jobs: 1, reason: "capacity", text: "The dispatcher has its largest count of machines." }]);
  });

  it("gives a machine to the repositories in the sequence of their names, when two runs have one id", () => {
    const settings: DispatchSettings = { ...SETTINGS, capacity: 1 };
    const rules: TrustRules = { ...RULES, repositories: [OTHER, REPO] };
    const there = run([job("queued", { repository: OTHER })], 100, { repository: OTHER, headRepository: OTHER });
    const views = [
      { repository: OTHER, view: { runs: [there], runners: [] } },
      { repository: REPO, view: { runs: [run([job("queued")])], runners: [] } },
    ];
    const result = plan(EMPTY_STATE, { now: 0, stopped: false, views, machines: [] }, { rules, times: TIMES, settings });
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
    expect(result.waits.map((wait) => [wait.run.repository, wait.jobs, wait.reason])).toEqual([[OTHER, 1, "capacity"]]);
  });

  it("has an empty memory that a caller cannot change", () => {
    expect([Object.isFrozen(EMPTY_STATE), Object.isFrozen(EMPTY_STATE.lives), Object.isFrozen(EMPTY_STATE.failures)]).toEqual([true, true, true]);
  });
});

describe("plan: the runs of a closed pull request", () => {
  /** This function gives a run with a count of queued jobs and the state of its pull request. */
  const queue = (runId: number, request?: "open" | "closed", jobs = 1): SourceRun => ({
    ...run(Array.from({ length: jobs }, (_, index) => job("queued", { jobId: runId * 10 + index, runId })), runId),
    ...(request === undefined ? {} : { request }),
  });
  const planOf = (runs: readonly SourceRun[], capacity: number, settings: Partial<DispatchSettings> = {}, facts: Facts = {}, state: DispatchState = EMPTY_STATE, text = ""): Plan =>
    plan(state, { ...seen({ runs, ...facts }), first: parseFirstList(text).entries }, { ...CONFIG, settings: { ...SETTINGS, capacity, ...settings } });
  const made = (result: Plan): readonly number[] => result.makes.map((each) => each.run.runId);
  const waits = (result: Plan): readonly (readonly [number, number, string])[] => result.waits.map((each) => [each.run.runId, each.jobs, each.reason]);

  it("gives the machine to newer work first, and names the old run that it holds back, with the reason", () => {
    const result = planOf([queue(100, "closed"), queue(101, "open"), queue(102)], 1);
    expect(made(result)).toEqual([101]);
    expect(result.waits).toEqual([
      { run: { ...KEY, runId: 102 }, jobs: 1, reason: "capacity", text: "The dispatcher has its largest count of machines." },
      { run: KEY, jobs: 1, reason: "leftover", text: "The pull request of the run is merged or closed. The run gets a machine when no other work waits." },
    ]);
    expect(result.wanted.map((each) => [each.run.runId, each.rank])).toEqual([[101, 1], [102, 2], [100, 3]]);
  });

  it("gives a machine to such a run when each other job has its machine, and never cancels it", () => {
    const result = planOf([queue(100, "closed", 2), queue(101, "open", 2)], 3);
    expect(made(result)).toEqual([101, 101, 100]);
    // No other work waits, thus the last job waits only for room.
    expect(waits(result)).toEqual([[100, 1, "capacity"]]);
    expect(made(planOf([queue(100, "closed")], 1))).toEqual([100]);
  });

  it("keeps the order of the run id for a run with an open request and for a run with no known state", () => {
    expect(made(planOf([queue(102), queue(101, "open"), queue(100)], 2))).toEqual([100, 101]);
  });

  it("holds such a run back while other work waits for its time, and leaves the machine free", () => {
    const first = planOf([queue(101, "open")], 2, { after: 30 });
    const result = planOf([queue(100, "closed"), queue(101, "open")], 2, { after: 30 }, { now: 1000 }, { ...first.state, queued: [...(first.state.queued ?? []), { run: KEY, jobId: 1000, at: -60_000 }] });
    expect(made(result)).toEqual([]);
    expect(waits(result)).toEqual([[101, 1, "after"], [100, 1, "leftover"]]);
  });

  it("holds such a run back while other work waits after a failure", () => {
    const failures: RunFailures[] = [{ run: { ...KEY, runId: 101 }, count: 1, at: 0 }];
    expect(waits(planOf([queue(100, "closed"), queue(101)], 2, {}, { now: 1000 }, { lives: [], failures }))).toEqual([[101, 1, "backoff"], [100, 1, "leftover"]]);
  });

  it("does not hold such a run back for a run that the policy or the labels refuse", () => {
    const fork: SourceRun = { ...queue(101), run: runRecord(101, { headRepository: "evil/app" }) };
    const gpu = run([job("queued", { jobId: 9, runId: 102, labels: ["run-102-1", "gpu"] })], 102);
    const result = planOf([queue(100, "closed"), fork, gpu], 1);
    expect(made(result)).toEqual([100]);
    expect(waits(result)).toEqual([[101, 1, "trust"], [102, 1, "label"]]);
  });

  it("gives such a run its place in the first list when a line names it", () => {
    const result = planOf([queue(100, "closed"), queue(101)], 1, {}, {}, EMPTY_STATE, `${REPO} run:100`);
    expect(made(result)).toEqual([100]);
    expect(waits(result)).toEqual([[101, 1, "capacity"]]);
    // The line also lifts the hold while other work waits after a failure.
    const failures: RunFailures[] = [{ run: { ...KEY, runId: 101 }, count: 1, at: 0 }];
    expect(made(planOf([queue(100, "closed"), queue(101)], 2, {}, { now: 1000 }, { lives: [], failures }, `${REPO} run:100`))).toEqual([100]);
  });

  it("ends no machine of such a run, when the machine waits for its job and when it does a job", () => {
    const lives = [life(A, "made"), life(B, "busy")];
    const own: SourceRun = { ...run([job("queued"), job("in_progress", { jobId: 2, runner: B })]), request: "closed" };
    const result = planOf([own, queue(102)], 2, {}, { machines: [listed(A), listed(B)], runners: [runner(A), runner(B, { online: true, busy: true })] }, memory(...lives));
    expect(result.destroys).toEqual([]);
    expect(states(result)).toEqual({ [A]: "made", [B]: "busy" });
  });

  it("gives no machine to such a run while other work waits, and changes nothing for the other work, for each queue", async () => {
    const specs = fc.uniqueArray(
      fc.record({ runId: fc.integer({ min: 100, max: 112 }), request: fc.constantFrom("open", "closed", undefined), jobs: fc.integer({ min: 1, max: 3 }), failed: fc.boolean() }),
      { maxLength: 7, selector: (each) => each.runId },
    );
    let held = 0;
    let served = 0;
    await fc.assert(
      fc.property(specs, fc.integer({ min: 1, max: 9 }), (each, capacity) => {
        const failures: RunFailures[] = each.filter((spec) => spec.failed).map((spec) => ({ run: { ...KEY, runId: spec.runId }, count: 1, at: 0 }));
        const at = (list: typeof each): Plan => planOf(list.map((spec) => queue(spec.runId, spec.request, spec.jobs)), capacity, {}, { now: 1000 }, { lives: [], failures });
        const closed = new Set(each.filter((spec) => spec.request === "closed").map((spec) => spec.runId));
        const result = at(each);
        const other = at(each.filter((spec) => spec.request !== "closed"));
        expect(made(result).filter((runId) => !closed.has(runId))).toEqual(made(other));
        const old = made(result).filter((runId) => closed.has(runId)).length;
        if (other.waits.length > 0) expect(old).toBe(0);
        for (const wait of result.waits) if (wait.reason === "leftover") expect([closed.has(wait.run.runId), other.waits.length > 0]).toEqual([true, true]);
        // Each job has a machine or a reason to wait.
        const jobs = each.reduce((sum, spec) => sum + spec.jobs, 0);
        expect(result.makes.length + result.waits.reduce((sum, wait) => sum + wait.jobs, 0)).toBe(jobs);
        if (old > 0) served += 1;
        if (result.waits.some((wait) => wait.reason === "leftover")) held += 1;
      }),
      { seed: 1225, numRuns: 500 },
    );
    expect([held > 20, served > 20]).toEqual([true, true]);
  });
});

describe("plan: the first list", () => {
  /** This function gives a run with a count of queued jobs, on the branch `b<id>` or on the branch of the test. */
  const queue = (runId: number, jobs = 1, over: Partial<RunRecord> = {}): SourceRun =>
    run(Array.from({ length: jobs }, (_, index) => job("queued", { jobId: runId * 10 + index, runId, ...(over.repository === undefined ? {} : { repository: over.repository }) })), runId, {
      headBranch: `b${runId}`,
      ...over,
    });
  /** This function gives the plan for the runs and for the text of a first list. */
  const planOf = (runs: readonly SourceRun[], text: string, capacity = 4, facts: Facts = {}, state: DispatchState = EMPTY_STATE): Plan =>
    plan(state, { ...seen({ runs, ...facts }), first: parseFirstList(text).entries }, { ...CONFIG, settings: { ...SETTINGS, capacity } });
  const made = (result: Plan): readonly number[] => result.makes.map((each) => each.run.runId);

  const three = [queue(102), queue(100), queue(101)];
  const rows: readonly (readonly [string, readonly SourceRun[], string, number, readonly number[]])[] = [
    ["the old order for an empty list", three, "", 4, [100, 101, 102]],
    ["the old order for a list that names no run of the view", three, `${REPO} run:999\n${OTHER} run:102\n${REPO} branch:main`, 4, [100, 101, 102]],
    ["the only machine to the newest run that a line names by its branch", three, `${REPO} branch:b102`, 1, [102]],
    ["the only machine to the newest run that a line names by its id", three, `${REPO} run:102`, 1, [102]],
    ["the machines in the order of the lines, then the other runs by their id", three, `${REPO} run:102\n${REPO} branch:b101`, 4, [102, 101, 100]],
    ["the machines in the order of the first line of each run", three, `${REPO} branch:b101\n${REPO} run:102\n${REPO} run:101`, 4, [101, 102, 100]],
    ["each machine that a first run wants before a machine of a different run", [queue(100, 2), queue(102, 3)], `${REPO} run:102`, 4, [102, 102, 102, 100]],
    ["each machine of the first line before the second line", [queue(100, 2), queue(101, 2), queue(102, 2)], `${REPO} run:102\n${REPO} run:101`, 5, [102, 102, 101, 101, 100]],
    ["a machine in turn to the runs of one line, the oldest first", [queue(102, 2, { headBranch: "fix" }), queue(101, 2, { headBranch: "fix" }), queue(100)], `${REPO} branch:fix`, 4, [101, 102, 101, 102]],
    ["the machines around a bad line", three, `${REPO} run:102\nbad line\n${REPO} run:101`, 4, [102, 101, 100]],
  ];
  for (const [name, runs, text, capacity, wanted] of rows) {
    it(`gives ${name}`, () => {
      expect(made(planOf(runs, text, capacity))).toEqual(wanted);
    });
  }

  it("gives the rank, the count of machines and the line of each run that wants a machine", () => {
    const large = job("queued", { jobId: 9, runId: 100, labels: ["run-100-1", "large"] });
    const runs = [{ ...queue(100), jobs: [...queue(100).jobs, large] }, queue(101), queue(102, 3)];
    const result = planOf(runs, `# the fix\n${REPO} run:102`, 1);
    expect(result.wanted).toEqual([
      { run: { ...KEY, runId: 102 }, rank: 1, jobs: 3, line: 2 },
      { run: { ...KEY, runId: 100 }, rank: 2, jobs: 2, line: null },
      { run: { ...KEY, runId: 101 }, rank: 3, jobs: 1, line: null },
    ]);
  });

  it("makes no machine for a run that the policy does not trust, also when a fork uses the name of a branch of the list", () => {
    const fork = queue(99, 1, { headBranch: "b102", headRepository: "evil/app" });
    const result = planOf([fork, ...three], `${REPO} run:99\n${REPO} branch:b102`, 1);
    expect(made(result)).toEqual([102]);
    expect(result.wanted.map((each) => each.run.runId)).toEqual([102, 100, 101]);
  });

  it("gives the machine to the next run while a first run waits after a failure", () => {
    const failures: RunFailures[] = [{ run: { ...KEY, runId: 102 }, count: 1, at: 0 }];
    const result = planOf(three, `${REPO} run:102`, 1, { now: 1000 }, { lives: [], failures });
    expect(made(result)).toEqual([100]);
    expect(result.waits[0]).toMatchObject({ run: { runId: 102 }, reason: "backoff" });
  });

  it("does not destroy a machine of a different run for a first run", () => {
    const lives = [life(A, "made"), life(B, "busy")];
    const runs = [run([job("queued"), job("in_progress", { jobId: 2, runner: B })]), queue(102)];
    const result = planOf(runs, `${REPO} run:102`, 2, { machines: [listed(A), listed(B)], runners: [runner(A), runner(B, { online: true, busy: true })] }, memory(...lives));
    expect(result.destroys).toEqual([]);
    expect(result.makes).toEqual([]);
    expect(result.waits).toMatchObject([{ run: { runId: 102 }, reason: "capacity" }]);
  });

  const ids = fc.uniqueArray(fc.integer({ min: 1, max: 12 }), { maxLength: 8 });
  const runsOf = ids.chain((each) => fc.tuple(...each.map((runId) => fc.record({ runId: fc.constant(runId), jobs: fc.integer({ min: 1, max: 3 }), headBranch: fc.constantFrom("main", "fix", "new") }))));
  const line = fc.oneof(
    fc.integer({ min: 1, max: 12 }).map((runId) => `${REPO} run:${runId}`),
    fc.constantFrom(`${REPO} branch:fix`, `${REPO} branch:new`, `${OTHER} branch:main`, "# a note", "", "a bad line"),
  );
  const ascending = (values: readonly number[]): readonly number[] => [...values].sort((a, b) => a - b);

  it("keeps the order of the run id for each run that the list does not name, and serves each named run before them", async () => {
    await fc.assert(
      fc.property(runsOf, fc.array(line, { maxLength: 6 }), fc.integer({ min: 1, max: 12 }), (specs, lines, capacity) => {
        const runs = specs.map(({ runId, jobs, headBranch }) => queue(runId, jobs, { headBranch }));
        const result = planOf(runs, lines.join("\n"), capacity);
        // This is a second statement of the list: the index of the first line with the text of the run or of its branch.
        const lineOf = (runId: number): number => {
          const spec = specs.find((each) => each.runId === runId);
          return lines.findIndex((each) => each === `${REPO} run:${runId}` || each === `${REPO} branch:${spec?.headBranch ?? ""}`);
        };
        const order = result.wanted.map((each) => each.run.runId);
        const named = order.filter((runId) => lineOf(runId) >= 0);
        const others = order.filter((runId) => lineOf(runId) < 0);
        expect(order).toEqual([...named, ...others]);
        expect(others).toEqual(ascending(others));
        expect(named.map(lineOf)).toEqual(ascending(named.map(lineOf)));
        expect(ascending(order)).toEqual(ascending(specs.map((each) => each.runId)));
        expect(result.wanted.map((each) => each.rank)).toEqual(order.map((_, index) => index + 1));

        // The list changes the order only. It does not change the count of the machines, and a run gets no more than it wants.
        const wants = specs.reduce((sum, each) => sum + each.jobs, 0);
        expect(result.makes).toHaveLength(Math.min(capacity, wants));
        const got = (runId: number): number => made(result).filter((each) => each === runId).length;
        for (const { runId, jobs } of specs) expect(got(runId)).toBeLessThanOrEqual(jobs);
        // A run with a machine has no run of an earlier line that still wants one.
        const short = named.filter((runId) => got(runId) < (specs.find((each) => each.runId === runId)?.jobs ?? 0));
        for (const runId of short) {
          const after = order.filter((each) => lineOf(each) < 0 || lineOf(each) > lineOf(runId));
          expect(after.map(got)).toEqual(after.map(() => 0));
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("gives the plan with no list when the list names no run of the view", async () => {
    await fc.assert(
      fc.property(runsOf, fc.integer({ min: 1, max: 12 }), (specs, capacity) => {
        const runs = specs.map(({ runId, jobs, headBranch }) => queue(runId, jobs, { headBranch }));
        const config = { ...CONFIG, settings: { ...SETTINGS, capacity } };
        expect(planOf(runs, `${OTHER} branch:main\n${REPO} run:999`, capacity)).toEqual(plan(EMPTY_STATE, seen({ runs }), config));
      }),
    );
  });
});

describe("plan: the events of a life", () => {
  it("gives a life each step that the facts show, in one pass", () => {
    const runs = [run([job("in_progress", { runner: A })])];
    const result = plan(memory(life(A, "asked")), seen({ now: 9000, runs, runners: [runner(A, { online: true, busy: true })], machines: [listed(A)] }), CONFIG);
    const step = (from: MachineState, on: MachineEvent, to: MachineState, transition: string): LifeStep => ({ machine: A, run: KEY, from, on, to, transition, at: 9000 });
    expect(result.steps).toEqual([
      step("asked", "provider.made", "made", "made"),
      step("made", "runner.registered", "registered", "registered"),
      step("registered", "job.started", "busy", "started"),
    ]);
    expect(result.state.lives).toEqual([{ machine: record(A), life: { state: "busy", at: 9000, fired: 0 } }]);
    expect(result.destroys).toEqual([]);
  });

  it("ends a job that started and ended between two passes, and asks the provider to destroy the machine", () => {
    const runs = [run([job("completed", { runner: A }), job("queued", { jobId: 2 })])];
    const result = plan(memory(life(A, "made")), seen({ runs, machines: [listed(A)] }), CONFIG);
    expect(events(result)).toEqual([
      [A, "runner.registered"],
      [A, "job.started"],
      [A, "job.completed"],
    ]);
    expect(result.destroys).toEqual([A]);
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 2 }]);
  });

  const live = [run([job("queued")])];
  const single: readonly (readonly [string, MachineState, Facts, readonly MachineEvent[]])[] = [
    ["a machine that operates", "asked", { runs: live, machines: [listed(A)], runners: [runner(A)] }, ["provider.made"]],
    ["a machine that the provider makes", "asked", { runs: live, machines: [listed(A, "making")], runners: [runner(A)] }, []],
    ["a runner that is connected", "made", { runs: live, machines: [listed(A)], runners: [runner(A, { online: true })] }, ["runner.registered"]],
    ["a runner that is not connected", "made", { runs: live, machines: [listed(A)], runners: [runner(A)] }, []],
    ["a runner that has a job", "registered", { runs: live, machines: [listed(A)], runners: [runner(A, { online: true, busy: true })] }, ["job.started"]],
    ["a runner that has no job", "registered", { runs: live, machines: [listed(A)], runners: [runner(A, { online: true })] }, []],
    ["a job in progress", "busy", { machines: [listed(A)], runners: [runner(A, { online: true, busy: true })], runs: [run([job("in_progress", { runner: A })])] }, []],
    ["a job in progress whose runner the source does not show", "busy", { machines: [listed(A)], runs: [run([job("in_progress", { runner: A })])] }, []],
    ["a runner with a job that the list of the jobs does not show", "busy", { machines: [listed(A)], runners: [runner(A, { online: true, busy: true })], runs: [run([job("queued")])] }, []],
    // GitHub can give the name of the runner to a job before the job starts. That job is not completed.
    ["a job that has the runner and did not start", "busy", { machines: [listed(A)], runners: [runner(A, { online: true, busy: true })], runs: [run([job("queued", { runner: A })])] }, []],
    ["a job that has the runner and did not start, on a runner that is not busy", "busy", { machines: [listed(A)], runners: [runner(A, { online: true })], runs: [run([job("queued", { runner: A })])] }, []],
    ["a new machine with a job that has the runner and did not start", "asked", { machines: [listed(A)], runners: [runner(A, { online: true, busy: true })], runs: [run([job("queued", { runner: A })])] }, ["provider.made", "runner.registered", "job.started"]],
    ["a completed job", "busy", { machines: [listed(A)], runners: [runner(A, { online: true, busy: true })], runs: [run([job("completed", { runner: A }), job("queued", { jobId: 2 })])] }, ["job.completed"]],
    ["a runner with no job", "busy", { machines: [listed(A)], runners: [runner(A, { online: true })], runs: [run([job("queued")])] }, ["job.completed"]],
    // A partial list of jobs can leave out a job that the runner does. Thus it ends no machine.
    ["a completed job in a partial list", "busy", { machines: [listed(A)], runners: [runner(A, { online: true, busy: true })], runs: [partialRun([job("completed", { runner: A })])] }, []],
    ["a completed job in a partial list, on a new machine", "asked", { machines: [listed(A)], runners: [runner(A, { online: true, busy: true })], runs: [partialRun([job("completed", { runner: A })])] }, ["provider.made", "runner.registered", "job.started"]],
    ["a runner with no job in a partial list", "busy", { machines: [listed(A)], runners: [runner(A, { online: true })], runs: [partialRun([job("queued")])] }, []],
    ["a runner with no registration and a partial list", "registered", { machines: [listed(A)], runs: [partialRun([job("queued")])] }, []],
    ["a partial list and a machine that stopped", "busy", { machines: [listed(A, "stopped")], runs: [partialRun([job("completed", { runner: A })])] }, ["provider.failed"]],
    ["a partial list and a machine that is not there", "busy", { machines: [], runs: [partialRun([job("completed", { runner: A })])] }, ["provider.destroyed"]],
    ["a partial list at the end of the time of a job", "busy", { now: 600_000, machines: [listed(A)], runs: [partialRun([job("completed", { runner: A })])] }, ["timer.job"]],
    ["a partial list and the stop switch", "busy", { stopped: true, machines: [listed(A)], runs: [partialRun([job("completed", { runner: A })])] }, ["stop"]],
    ["a run that ended", "busy", { machines: [listed(A)] }, ["job.completed"]],
    ["a run that ended, before the machine operates", "asked", { machines: [listed(A, "making")] }, ["job.none"]],
    ["a run that ended, before the provider lists the machine", "asked", { machines: [] }, ["job.none"]],
    ["a run that ended, with a connected runner", "registered", { machines: [listed(A)], runners: [runner(A, { online: true })] }, ["job.none"]],
    ["a machine that stopped", "made", { machines: [listed(A, "stopped")], runs: [run([job("queued")])] }, ["provider.failed"]],
    ["a machine that stopped with a job", "busy", { machines: [listed(A, "stopped")], runs: [run([job("in_progress", { runner: A })])] }, ["provider.failed"]],
    ["a machine that is not there", "made", { machines: [], runs: [run([job("queued")])] }, ["provider.destroyed"]],
    ["a machine that is not there, with a job", "busy", { machines: [], runs: [run([job("in_progress", { runner: A })])] }, ["provider.destroyed"]],
    ["a machine that the provider does not list after the request", "asked", { machines: [], runs: live, runners: [runner(A)] }, []],
    ["a runner with no registration, before the machine operates", "asked", { runs: live, machines: [listed(A, "making")] }, ["job.none"]],
    ["a runner with no registration, on a machine that operates", "asked", { runs: live, machines: [listed(A)] }, ["provider.made", "job.none"]],
    ["a runner with no registration", "made", { runs: live, machines: [listed(A)] }, ["job.none"]],
    ["a runner with no registration, after its connection", "registered", { runs: live, machines: [listed(A)] }, ["job.none"]],
    ["a runner with no registration, when the view is not known", "made", { runs: null, machines: [listed(A)] }, []],
    ["the stop switch", "busy", { stopped: true, machines: [listed(A)], runs: [run([job("in_progress", { runner: A })])] }, ["stop"]],
    ["a stop switch that the dispatcher cannot read", "busy", { stopped: null, machines: [listed(A)], runs: [run([job("in_progress", { runner: A })])] }, []],
    ["a run that the policy does not trust", "registered", { machines: [listed(A)], runs: [run([job("queued")], 100, { actor: "evil" })] }, ["stop"]],
    ["a machine in the state done that is not there", "done", { machines: [] }, ["provider.destroyed"]],
    ["a machine in the state done that is there", "done", { machines: [listed(A)] }, []],
    ["a machine in the state done, after the first wait", "done", { now: 5000, machines: [listed(A)] }, ["timer.destroy"]],
    ["a machine in the state done, after the first wait, with no list", "done", { now: 5000, machines: null }, ["timer.destroy"]],
  ];
  for (const [name, state, facts, wanted] of single) {
    it(`gives a machine in the state ${state} ${wanted.length === 0 ? "no event" : `the event ${wanted.join(", ")}`} for ${name}`, () => {
      const result = plan(memory(life(A, state)), seen(facts), CONFIG);
      expect(events(result).map(([, on]) => on)).toEqual(wanted);
    });
  }

  it("stops a machine of a repository that the rules do not serve", () => {
    const stray = life(A, "registered", 0, { repository: "octo/other" });
    const result = plan(memory(stray), seen({ machines: [listed(A, "operating", { repository: "octo/other" })] }), CONFIG);
    expect(events(result)).toEqual([[A, "stop"]]);
    expect(result.destroys).toEqual([A]);
  });

  it("gives no event that needs a fact that the pass does not have", () => {
    const lives = MACHINE_STATES.filter((state) => state !== "destroyed").map((state, index) => life(`rd-100-1-0000000${index}`, state));
    const result = plan(memory(...lives), { now: 1000, stopped: null, views: [{ repository: REPO, view: null }], machines: null }, CONFIG);
    expect(result).toEqual({ state: { lives, failures: [] }, steps: [], adopted: [], destroys: [], removals: [], makes: [], waits: [], wanted: [] });
  });

  it("fires the timer of each state at the end of its wait, and not before", () => {
    const waits: readonly (readonly [MachineState, number, MachineEvent])[] = [
      ["asked", 60_000, "timer.make"],
      ["made", 60_000, "timer.register"],
      ["registered", 30_000, "timer.idle"],
      ["busy", 600_000, "timer.job"],
      ["done", 5000, "timer.destroy"],
    ];
    for (const [state, wait, fires] of waits) {
      // Each fact is not known. Thus only the timer can give an event.
      const facts = (now: number): Observation => ({ now, stopped: false, views: [{ repository: REPO, view: null }], machines: null });
      expect(plan(memory(life(A, state, 1000)), facts(1000 + wait - 1), CONFIG).steps).toEqual([]);
      const result = plan(memory(life(A, state, 1000)), facts(1000 + wait), CONFIG);
      expect(events(result)).toEqual([[A, fires]]);
      expect(result.destroys).toEqual([A]);
      expect(states(result)).toEqual({ [A]: "done" });
    }
  });

  it("asks the provider again for a machine in the state done, with each wait two times the wait before it", () => {
    let state = memory(life(A, "done", 0));
    const asked: number[] = [];
    for (let now = 0; now <= 200_000; now += 1000) {
      const result = plan(state, seen({ now, machines: [listed(A)] }), CONFIG);
      if (result.destroys.length > 0) asked.push(now);
      state = result.state;
    }
    expect(asked).toEqual([5000, 15_000, 35_000, 75_000, 115_000, 155_000, 195_000]);
  });

  it("gives one event at most to a life after the events that the facts show", () => {
    // The machine stopped, the stop switch is on, the run ended, and the timer fired: one transition to the state done.
    const result = plan(memory(life(A, "made", 0)), seen({ now: 999_000, stopped: true, machines: [listed(A, "stopped")] }), CONFIG);
    expect(events(result)).toEqual([[A, "provider.failed"]]);
    expect(result.destroys).toEqual([A]);
  });

  it("starts the life of a machine that the provider lists and the memory does not have", () => {
    const runs = [run([job("in_progress", { runner: A }), job("queued", { jobId: 2 })])];
    const machines = [listed(A), listed(B, "making"), listed(C, "operating", { runId: 300 })];
    const result = plan(EMPTY_STATE, seen({ now: 4000, runs, runners: [runner(A, { online: true, busy: true }), runner(B, { runnerId: 8 })], machines }), CONFIG);
    expect(result.adopted).toEqual([A, B, C]);
    // The machine C has a run that ended. Thus no machine stays without a job.
    expect(events(result)).toEqual([
      [A, "provider.made"],
      [A, "runner.registered"],
      [A, "job.started"],
      [C, "provider.made"],
      [C, "job.none"],
    ]);
    expect(states(result)).toEqual({ [A]: "busy", [B]: "asked", [C]: "done" });
    // The machine B waits for the queued job. Thus the plan asks for no more machine.
    expect(result.makes).toEqual([]);
    expect(result.destroys).toEqual([C]);
  });

  it("does not start a life when the provider gave no list, and lists a machine one time", () => {
    expect(plan(EMPTY_STATE, seen({ machines: null }), CONFIG).adopted).toEqual([]);
    const twice = plan(EMPTY_STATE, seen({ runs: [run([job("queued")])], runners: [runner(A)], machines: [listed(A, "making"), listed(A, "stopped")] }), CONFIG);
    expect(twice.adopted).toEqual([A]);
    expect(twice.steps).toEqual([]);
  });

  it("keeps the life of the memory for a machine that the provider lists with a different record", () => {
    const result = plan(memory(life(A, "made")), seen({ runs: [run([job("queued")])], runners: [runner(A)], machines: [listed(A, "operating", { runId: 999, size: "large" })] }), CONFIG);
    expect(result.adopted).toEqual([]);
    expect(result.state.lives).toEqual([life(A, "made")]);
  });

  it("takes a connected runner as the proof that the provider made the machine", () => {
    // The list of the provider can be late. A runner that is connected shows that the machine operates.
    const facts = seen({ runs: [run([job("queued")])], runners: [runner(A, { online: true })], machines: [listed(A, "making")] });
    const result = plan(memory(life(A, "asked")), facts, CONFIG);
    expect(events(result)).toEqual([
      [A, "provider.made"],
      [A, "runner.registered"],
    ]);
    expect(states(result)).toEqual({ [A]: "registered" });
  });

  it("fires the timer of a machine with a job whose run the view does not show", () => {
    // The runner has a job, and the view does not have its run. Thus only the timer of the job can end the life.
    const facts = (now: number): Observation => seen({ now, runs: [], runners: [runner(A, { online: true, busy: true })], machines: [listed(A)] });
    expect(plan(memory(life(A, "busy", 1000)), facts(600_999), CONFIG).steps).toEqual([]);
    const result = plan(memory(life(A, "busy", 1000)), facts(601_000), CONFIG);
    expect(events(result)).toEqual([[A, "timer.job"]]);
    expect(result.destroys).toEqual([A]);
  });

  it("keeps the first life of the memory when two lives have one name", () => {
    const facts = seen({ runs: [run([job("in_progress", { runner: A })])], runners: [runner(A, { online: true, busy: true })], machines: [listed(A)] });
    const result = plan(memory(life(A, "busy"), life(A, "asked")), facts, CONFIG);
    expect(result.steps).toEqual([]);
    expect(result.state.lives).toEqual([life(A, "busy")]);
  });
});

describe("plan: more machines than jobs", () => {
  it("ends the machines with no connected runner, the newest first", () => {
    const lives = [life(A, "asked", 1000), life(B, "asked", 3000), life(C, "made", 2000)];
    const machines = [listed(A, "making"), listed(B, "making"), listed(C)];
    const runners = [runner(A, { runnerId: 1 }), runner(B, { runnerId: 2 }), runner(C, { runnerId: 3 })];
    const result = plan(memory(...lives), seen({ now: 4000, runs: [run([job("queued")])], machines, runners }), CONFIG);
    expect(events(result)).toEqual([
      [B, "job.none"],
      [A, "job.none"],
    ]);
    expect(states(result)).toEqual({ [A]: "done", [B]: "done", [C]: "made" });
    expect(result.destroys).toEqual([B, A]);
    expect(result.removals.map((each) => each.name)).toEqual([A, B]);
    expect(result.makes).toEqual([]);
  });

  it("ends no machine for a partial list of jobs, because the list can leave out a queued job", () => {
    const lives = [life(A, "asked", 1000), life(B, "made", 3000)];
    const facts = (runs: readonly SourceRun[]): Observation =>
      seen({ now: 4000, runs, machines: [listed(A, "making"), listed(B)], runners: [runner(A, { runnerId: 1 }), runner(B, { runnerId: 2 })] });
    const partial = plan(memory(...lives), facts([partialRun([job("queued")])]), CONFIG);
    expect([partial.steps, partial.destroys, partial.removals, partial.makes]).toEqual([[], [], [], []]);
    expect(events(plan(memory(...lives), facts([run([job("queued")])]), CONFIG))).toEqual([[A, "job.none"]]);
  });

  it("keeps a connected runner for the time of its timer, because it can have a job that the source does not show", () => {
    const lives = [life(A, "registered", 0), life(B, "registered", 0)];
    const runners = [runner(A, { online: true }), runner(B, { runnerId: 8, online: true })];
    const facts: Facts = { runs: [run([job("in_progress", { runner: "other" }), job("queued", { jobId: 2 })])], machines: [listed(A), listed(B)], runners };
    expect(plan(memory(...lives), seen({ ...facts, now: 29_999 }), CONFIG).steps).toEqual([]);
    expect(events(plan(memory(...lives), seen({ ...facts, now: 30_000 }), CONFIG))).toEqual([
      [A, "timer.idle"],
      [B, "timer.idle"],
    ]);
  });

  it("counts the machines of each size against the jobs of that size", () => {
    const lives = [life(A, "asked", 0, { size: "large" }), life(B, "asked", 0)];
    const machines = [listed(A, "making", { size: "large" }), listed(B, "making")];
    const runners = [runner(A, { runnerId: 1 }), runner(B, { runnerId: 2 })];
    const result = plan(memory(...lives), seen({ runs: [run([job("queued")])], machines, runners }), CONFIG);
    expect(events(result)).toEqual([[A, "job.none"]]);
  });

  it("ends the machine with the last name first, when two machines have one state and one time", () => {
    const lives = [life(A, "asked", 1000), life(B, "asked", 1000)];
    const facts = seen({ now: 4000, runs: [run([job("queued")])], machines: [listed(A, "making"), listed(B, "making")], runners: [runner(A, { runnerId: 1 }), runner(B, { runnerId: 2 })] });
    expect(events(plan(memory(...lives), facts, CONFIG))).toEqual([[B, "job.none"]]);
    expect(events(plan(memory(...[...lives].reverse()), facts, CONFIG))).toEqual([[B, "job.none"]]);
  });

  it("ends a machine of a size that the settings do not have", () => {
    const lives = [life(A, "made", 0, { size: "old" })];
    const result = plan(memory(...lives), seen({ runs: [run([job("queued")])], runners: [runner(A)], machines: [listed(A, "operating", { size: "old" })] }), CONFIG);
    expect(events(result)).toEqual([[A, "job.none"]]);
    expect(result.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
  });
});

describe("plan: the wait after a machine that failed", () => {
  const failed = (count: number, at: number): DispatchState => ({ lives: [], failures: [{ run: KEY, count, at }] });
  const queued = (now: number): Observation => seen({ now, runs: [run([job("queued")])] });
  const text = "A machine of the run failed before a job. The dispatcher waits before the next request.";

  for (const [count, wait] of [
    [1, 5000],
    [2, 10_000],
    [3, 20_000],
    [4, 40_000],
    [5, 40_000],
    [60, 40_000],
  ] as const) {
    it(`waits ${wait} ms after ${count} failures of a run`, () => {
      const early = plan(failed(count, 1000), queued(1000 + wait - 1), CONFIG);
      expect(early.makes).toEqual([]);
      expect(early.waits).toEqual([{ run: KEY, jobs: 1, reason: "backoff", text }]);
      expect(early.state.failures).toEqual([{ run: KEY, count, at: 1000 }]);
      const late = plan(failed(count, 1000), queued(1000 + wait), CONFIG);
      expect(late.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
      expect(late.waits).toEqual([]);
    });
  }

  it("does not hold a different run", () => {
    const runs = [run([job("queued")]), run([job("queued", { runId: 101 })], 101)];
    const result = plan(failed(3, 0), seen({ now: 1000, runs }), CONFIG);
    expect(result.makes).toEqual([{ run: { ...KEY, runId: 101 }, size: "small", jobId: 1 }]);
    expect(result.waits.map((each) => [each.run.runId, each.reason])).toEqual([[100, "backoff"]]);
  });

  it("counts a failure in the pass that sees it, and holds the next request of the run", () => {
    const result = plan(memory(life(A, "made", 0)), seen({ now: 2000, runs: [run([job("queued")])], machines: [listed(A, "stopped")] }), CONFIG);
    expect(events(result)).toEqual([[A, "provider.failed"]]);
    expect(result.state.failures).toEqual([{ run: KEY, count: 1, at: 2000 }]);
    expect(result.makes).toEqual([]);
    expect(result.waits.map((each) => each.reason)).toEqual(["backoff"]);
  });

  it("ends the count of a run that the view does not show, and keeps it when the view is not known", () => {
    expect(plan(failed(2, 0), seen({ now: 1000 }), CONFIG).state.failures).toEqual([]);
    expect(plan(failed(2, 0), seen({ now: 1000, runs: null }), CONFIG).state.failures).toEqual([{ run: KEY, count: 2, at: 0 }]);
    const other: DispatchState = { lives: [], failures: [{ run: { ...KEY, repository: "octo/other" }, count: 2, at: 0 }] };
    expect(plan(other, seen({ now: 1000 }), CONFIG).state.failures).toEqual([]);
  });

  const step = (transition: string, from: MachineState, at = 7000): LifeStep => ({ machine: A, run: KEY, from, on: "stop", to: "done", transition, at });
  const before: readonly RunFailures[] = [{ run: KEY, count: 2, at: 1000 }, { run: { ...KEY, runId: 101 }, count: 1, at: 500 }];
  const counted: readonly (readonly [string, MachineState])[] = [
    ["failed", "asked"],
    ["failed", "made"],
    ["failed", "registered"],
    ["lost", "made"],
    ["lost", "registered"],
    ["make-late", "asked"],
    ["register-late", "made"],
  ];
  for (const [transition, from] of counted) {
    it(`counts the transition ${transition} from the state ${from} as a failure of the run`, () => {
      expect(noteStep(before, step(transition, from))).toEqual([{ run: { ...KEY, runId: 101 }, count: 1, at: 500 }, { run: KEY, count: 3, at: 7000 }]);
      expect(noteStep([], step(transition, from))).toEqual([{ run: KEY, count: 1, at: 7000 }]);
    });
  }
  const notCounted: readonly (readonly [string, MachineState])[] = [
    ["failed", "busy"],
    ["lost", "busy"],
    ["made", "asked"],
    ["registered", "made"],
    ["completed", "busy"],
    ["no-job", "made"],
    ["stopped", "made"],
    ["idle-late", "registered"],
    ["job-late", "busy"],
    ["destroy-again", "done"],
    ["destroyed", "done"],
  ];
  for (const [transition, from] of notCounted) {
    it(`does not count the transition ${transition} from the state ${from}`, () => {
      expect(noteStep(before, step(transition, from))).toBe(before);
    });
  }
  it("ends the count of a run at the start of a job", () => {
    expect(noteStep(before, step("started", "registered"))).toEqual([{ run: { ...KEY, runId: 101 }, count: 1, at: 500 }]);
  });
});

describe("plan: the runner registrations", () => {
  const D = "rd-100-1-0000000d";
  it("removes a registration of the dispatcher with no job when its machine has no more work, or is not there", () => {
    const lives = [life(A, "done"), life(B, "registered"), life(C, "busy")];
    const machines = [listed(A), listed(B), listed(C)];
    const runners = [
      runner(A, { runnerId: 1 }),
      runner(B, { runnerId: 2, online: true }),
      runner(C, { runnerId: 3, online: true, busy: true }),
      runner(D, { runnerId: 4 }),
      runner("rd-100-1-0000000e", { runnerId: 5, busy: true }),
      runner("ci-100-1-0000000a", { runnerId: 6 }),
      runner("laptop", { runnerId: 7 }),
    ];
    const runs = [run([job("in_progress", { runner: C }), job("queued", { jobId: 2 })])];
    const result = plan(memory(...lives), seen({ runs, runners, machines }), CONFIG);
    expect(result.removals).toEqual([
      { repository: REPO, runnerId: 1, name: A },
      { repository: REPO, runnerId: 4, name: D },
    ]);
  });

  it("removes the registration of a machine in the pass that ends the work of the machine", () => {
    const result = plan(memory(life(A, "registered")), seen({ runners: [runner(A, { online: true })], machines: [listed(A)] }), CONFIG);
    expect(events(result)).toEqual([[A, "job.none"]]);
    expect(result.removals).toEqual([{ repository: REPO, runnerId: 7, name: A }]);
  });

  it("removes the registration of a machine that the pass sees destroyed", () => {
    const result = plan(memory(life(A, "done")), seen({ runners: [runner(A)], machines: [] }), CONFIG);
    expect(result.state.lives).toEqual([]);
    expect(result.removals).toEqual([{ repository: REPO, runnerId: 7, name: A }]);
  });

  it("keeps a registration with no life when the provider gave no list", () => {
    expect(plan(EMPTY_STATE, seen({ runners: [runner(D)], machines: null }), CONFIG).removals).toEqual([]);
    expect(plan(EMPTY_STATE, seen({ runners: [runner(D)], machines: [] }), CONFIG).removals).toEqual([{ repository: REPO, runnerId: 7, name: D }]);
  });

  it("removes a registration in a repository that is not the repository of the machine with its name", () => {
    const stray = life(A, "registered", 0, { repository: "octo/other" });
    const result = plan(memory(stray), seen({ runners: [runner(A)], machines: [listed(A, "operating", { repository: "octo/other" })] }), CONFIG);
    expect(result.removals).toEqual([{ repository: REPO, runnerId: 7, name: A }]);
  });

  it("removes a registration with the name of a machine that works for a different served repository", () => {
    const rules: TrustRules = { ...RULES, repositories: [REPO, OTHER] };
    const there = { repository: OTHER };
    const runs = [run([job("in_progress", { ...there, runner: A })], 100, { ...there, headRepository: OTHER })];
    const views = [
      { repository: REPO, view: { runs: [], runners: [runner(A, { runnerId: 3 })] } },
      { repository: OTHER, view: { runs, runners: [runner(A, { runnerId: 4, online: true, busy: true })] } },
    ];
    const result = plan(memory(life(A, "busy", 0, there)), { now: 0, stopped: false, views, machines: [listed(A, "operating", there)] }, { ...CONFIG, rules });
    expect(result.steps).toEqual([]);
    expect(result.removals).toEqual([{ repository: REPO, runnerId: 3, name: A }]);
  });

  it("removes a registration with the name of a machine of a different served repository that the pass did not see", () => {
    const rules: TrustRules = { ...RULES, repositories: [REPO, OTHER] };
    const there = { repository: OTHER };
    const views = [
      { repository: REPO, view: { runs: [], runners: [runner(A, { runnerId: 3 })] } },
      { repository: OTHER, view: null },
    ];
    const result = plan(memory(life(A, "registered", 0, there)), { now: 0, stopped: false, views, machines: [listed(A, "operating", there)] }, { ...CONFIG, rules });
    expect(result.removals).toEqual([{ repository: REPO, runnerId: 3, name: A }]);
  });

  it("removes a registration one time when two views name one repository with a different case", () => {
    const runners = [runner(D, { runnerId: 4 })];
    const views = [
      { repository: REPO, view: { runs: [], runners } },
      { repository: REPO.toUpperCase(), view: { runs: [], runners } },
    ];
    expect(plan(EMPTY_STATE, { now: 0, stopped: false, views, machines: [] }, CONFIG).removals).toEqual([{ repository: REPO, runnerId: 4, name: D }]);
  });

  describe("in a named scope, for example an organization", () => {
    const rules: TrustRules = { ...RULES, repositories: [REPO, OTHER] };
    const there = { repository: OTHER };
    const SCOPE = "organization:octo";
    const config = { ...CONFIG, rules };
    const facts = (views: Observation["views"], machines: Observation["machines"] = []): Observation => ({ now: 0, stopped: false, views, machines });

    it("removes a registration of the scope one time, also when each view of the scope shows it", () => {
      const runners = [runner(D, { runnerId: 4 })];
      const views = [
        { repository: REPO, view: { runs: [], runners, scope: SCOPE } },
        { repository: OTHER, view: { runs: [], runners, scope: SCOPE } },
      ];
      expect(plan(EMPTY_STATE, facts(views), config).removals).toEqual([{ repository: REPO, runnerId: 4, name: D }]);
      // Two scopes with the same id of a registration are two registrations.
      const split = [views[0], { repository: OTHER, view: { runs: [], runners } }] as Observation["views"];
      expect(plan(EMPTY_STATE, facts(split), config).removals).toEqual([
        { repository: REPO, runnerId: 4, name: D },
        { repository: OTHER, runnerId: 4, name: D },
      ]);
      // A named scope with the text of a repository name is not the scope of that repository.
      const lookalike = [{ repository: REPO, view: { runs: [], runners, scope: OTHER } }, split[1]] as Observation["views"];
      expect(plan(EMPTY_STATE, facts(lookalike), config).removals).toEqual([
        { repository: REPO, runnerId: 4, name: D },
        { repository: OTHER, runnerId: 4, name: D },
      ]);
    });

    it("removes the registration of a machine of a different repository of the scope when the machine has no more work", () => {
      const runners = [runner(A, { runnerId: 5 })];
      const views = [
        { repository: REPO, view: { runs: [], runners, scope: SCOPE } },
        { repository: OTHER, view: { runs: [], runners, scope: SCOPE } },
      ];
      const machines = [listed(A, "operating", there)];
      expect(plan(memory(life(A, "done", 0, there)), facts(views, machines), config).removals).toEqual([{ repository: REPO, runnerId: 5, name: A }]);
      const waiting = [run([job("queued", { ...there })], 100, { ...there, headRepository: OTHER })];
      const working = [views[0], { repository: OTHER, view: { runs: waiting, runners, scope: SCOPE } }] as Observation["views"];
      expect(plan(memory(life(A, "registered", 0, there)), facts(working, machines), config).removals).toEqual([]);
    });

    it("keeps the registration of a machine when the pass did not see the repository of the machine", () => {
      const views = [
        { repository: REPO, view: { runs: [], runners: [runner(A, { runnerId: 5 })], scope: SCOPE } },
        { repository: OTHER, view: null },
      ];
      const machines = [listed(A, "operating", there)];
      expect(plan(memory(life(A, "done", 0, there)), facts(views, machines), config).removals).toEqual([]);
      // The registration of a machine of a repository that the rules do not serve stays also, until the life of the machine ends.
      const stray = { repository: "octo/other" };
      const alone = [views[0]] as Observation["views"];
      expect(plan(memory(life(A, "done", 0, stray)), facts(alone, [listed(A, "operating", stray)]), config).removals).toEqual([]);
      expect(plan(EMPTY_STATE, facts(alone, []), config).removals).toEqual([{ repository: REPO, runnerId: 5, name: A }]);
    });

    it("removes a registration of the scope with the name of a machine of a different scope", () => {
      const views = [
        { repository: REPO, view: { runs: [], runners: [runner(A, { runnerId: 5 })], scope: SCOPE } },
        { repository: OTHER, view: { runs: [], runners: [] } },
      ];
      const machines = [listed(A, "operating", there)];
      expect(plan(memory(life(A, "registered", 0, there)), facts(views, machines), config).removals).toEqual([{ repository: REPO, runnerId: 5, name: A }]);
    });
  });
});

describe("plan: each sequence of facts", () => {
  const names = [A, B, C, "rd-101-1-0000000d", "rd-101-1-0000000e", "ci-100-1-0000000a"];
  const name = fc.constantFrom(...names);
  const state = fc.constantFrom<MachineState>("asked", "made", "registered", "busy", "done");
  const size = fc.constantFrom("small", "large", "old");
  const runId = fc.constantFrom(100, 101, 102);
  const recordOf = fc.record({ name, size, repository: fc.constantFrom(REPO, "Octo/App", "octo/other"), runId, runAttempt: fc.constant(1) });
  const lifeOf = fc.record({ machine: recordOf, life: fc.record({ state, at: fc.integer({ min: 0, max: 700_000 }), fired: fc.nat(4) }) });
  const status = fc.constantFrom<MachineStatus>("making", "operating", "stopped");
  const jobOf = fc.record({
    repository: fc.constant(REPO),
    jobId: fc.nat(50),
    runId,
    runAttempt: fc.constant(1),
    labels: fc.subarray(["run-100-1", "run-101-1", "run-102-1", "small", "large", "gpu"], { minLength: 1 }),
    status: fc.constantFrom<JobStatus>("queued", "in_progress", "completed"),
    runner: fc.option(name, { nil: null }),
  });
  const runOfSource = fc.record({
    run: fc.record({
      repository: fc.constant(REPO),
      runId,
      runAttempt: fc.constant(1),
      event: fc.constantFrom("push", "pull_request"),
      headRepository: fc.constantFrom(REPO, "evil/app"),
      actor: fc.constantFrom("octo", "evil"),
      triggeringActor: fc.constantFrom("octo", "Octo"),
    }),
    jobs: fc.array(jobOf, { maxLength: 5 }),
    partial: fc.boolean(),
  });
  const runnerOf = fc.record({ runnerId: fc.nat(50), name, online: fc.boolean(), busy: fc.boolean() });
  const view = fc.option(fc.record({ runs: fc.array(runOfSource, { maxLength: 4 }), runners: fc.array(runnerOf, { maxLength: 6 }) }), { nil: null });
  const facts = fc.record({
    now: fc.integer({ min: 0, max: 700_000 }),
    stopped: fc.constantFrom(true, false, null),
    views: view.map((each) => [{ repository: REPO, view: each }]),
    machines: fc.option(fc.array(fc.record({ machine: recordOf, status }), { maxLength: 6 }), { nil: null }),
  });
  const memoryOf = fc.record({
    lives: fc.uniqueArray(lifeOf, { maxLength: 5, selector: (each) => each.machine.name }),
    failures: fc.uniqueArray(fc.record({ run: fc.record({ repository: fc.constant(REPO), runId, runAttempt: fc.constant(1) }), count: fc.integer({ min: 1, max: 9 }), at: fc.nat(700_000) }), {
      maxLength: 3,
      selector: (each) => each.run.runId,
    }),
  });
  const capacity = fc.integer({ min: 1, max: 6 });
  const emits = new Set(MACHINE_LIFECYCLE.transitions.filter((each) => (each.emits ?? []).includes("provider.destroy")).map((each) => each.id));
  const freeze = <T>(value: T): T => {
    if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
      Object.freeze(value);
      Object.values(value).forEach(freeze);
    }
    return value;
  };

  it("holds the rules of a plan for each memory and each set of facts", async () => {
    await fc.assert(
      fc.property(memoryOf, facts, capacity, (before, observed, most) => {
        const config: DispatchConfig = { ...CONFIG, settings: { ...SETTINGS, capacity: most } };
        // The plan has no effect: it does not change a frozen input.
        const result = plan(freeze(before), freeze(observed), config);
        const view = observed.views[0]?.view ?? null;
        const start = new Map<string, MachineState>(before.lives.map((each) => [each.machine.name, each.life.state]));
        for (const listed of observed.machines ?? []) if (!start.has(listed.machine.name)) start.set(listed.machine.name, "asked");

        // Each life follows the document, from the state that it had.
        const trace: Transition[] = result.steps.map((step) => ({ machine: MACHINE_LIFECYCLE.id, instance: step.machine, from: step.from, on: step.on, to: step.to, at: step.at }));
        expect(replay(MACHINE_LIFECYCLE, trace, { machine: MACHINE_LIFECYCLE.id })).toEqual([]);
        const first = new Map<string, LifeStep>();
        for (const step of result.steps) if (!first.has(step.machine)) first.set(step.machine, step);
        for (const [machine, step] of first) expect(step.from).toBe(start.get(machine));
        expect(result.steps.every((step) => step.at === observed.now)).toBe(true);

        // The memory has each machine one time, with the state after its last step, and no destroyed machine.
        const last = new Map<string, MachineState>(start);
        for (const step of result.steps) last.set(step.machine, step.to);
        const kept = [...last].filter(([, at]) => at !== "destroyed");
        expect(Object.fromEntries(result.state.lives.map((each) => [each.machine.name, each.life.state]))).toEqual(Object.fromEntries(kept));
        expect(result.state.lives).toHaveLength(kept.length);

        // The plan asks the provider to destroy a machine at each transition of the document that tells so, and at no other.
        expect([...result.destroys].sort()).toEqual([...new Set(result.steps.filter((step) => emits.has(step.transition)).map((step) => step.machine))].sort());

        // The capacity, the stop switch and the trust hold each request for a machine.
        expect(result.makes.length).toBeLessThanOrEqual(Math.max(0, most - result.state.lives.length));
        if (observed.stopped !== false || observed.machines === null || view === null) expect(result.makes).toEqual([]);
        for (const make of result.makes) {
          const shown = view?.runs.find((each) => each.run.runId === make.run.runId);
          expect(shown === undefined ? false : decide(RULES, shown.run).trusted).toBe(true);
          expect(SETTINGS.sizes).toContain(make.size);
          // Each machine is for one queued job of its run, with the size of the machine.
          const fits = (each: SourceJob): boolean =>
            each.jobId === make.jobId && each.status === "queued" && sizeOfLabels(SETTINGS, runLabel(make.run), each.labels) === make.size;
          // Two machines of one pass are not for one job. The random views can give one id to two jobs.
          const twins = result.makes.filter((each) => each.run.runId === make.run.runId && each.jobId === make.jobId).length;
          expect(twins).toBeLessThanOrEqual(shown?.jobs.filter(fits).length ?? 0);
          expect(shown?.jobs.some(fits)).toBe(true);
        }

        // With the stop switch on, each machine that stays is in the state done.
        if (observed.stopped === true) expect(result.state.lives.every((each) => each.life.state === "done")).toBe(true);
        // A machine of a run that is not trusted, or of a repository that is not served, does not stay in work.
        for (const each of result.state.lives) {
          const shown = view?.runs.find((candidate) => candidate.run.runId === each.machine.runId);
          const refused = each.machine.repository === "octo/other" || (shown !== undefined && !decide(RULES, shown.run).trusted);
          if (refused) expect(each.life.state).toBe("done");
        }

        // A run with a partial list of jobs ends no machine: only a fact from a different read, or a timer, does.
        const partial = (each: RunKey): boolean => view?.runs.find((candidate) => candidate.run.runId === each.runId)?.partial === true;
        for (const step of result.steps) if (step.on === "job.completed" || step.on === "job.none") expect(partial(step.run)).toBe(false);

        // A machine does not wait for a job when a view that the pass has shows no registration of its runner.
        if (view !== null) {
          for (const each of result.state.lives) {
            if (each.life.state === "busy" || each.life.state === "done" || partial(each.machine)) continue;
            expect(view.runners.some((candidate) => candidate.name === each.machine.name)).toBe(true);
          }
        }

        // A fact that the pass does not have gives no event.
        const ons = new Set(result.steps.map((step) => step.on));
        if (observed.machines === null) {
          expect(result.adopted).toEqual([]);
          expect(ons.has("provider.destroyed") || ons.has("provider.failed")).toBe(false);
        }
        if (view === null) {
          for (const on of ["runner.registered", "job.started", "job.completed", "job.none"] as const) expect(ons.has(on)).toBe(false);
          expect(result.removals).toEqual([]);
          expect(result.state.failures.length).toBeGreaterThanOrEqual(before.failures.length);
        }

        // The plan removes only registrations of this dispatcher that have no job.
        for (const removal of result.removals) {
          expect(parseMachineName("rd", removal.name)).not.toBeNull();
          expect(view?.runners.some((each) => each.runnerId === removal.runnerId && each.name === removal.name && !each.busy)).toBe(true);
          const kept = result.state.lives.find((each) => each.machine.name === removal.name && each.machine.repository !== "octo/other");
          expect(kept === undefined || kept.life.state === "done").toBe(true);
        }
      }),
      { numRuns: 3000, seed: 20261110 },
    );
  });
});

describe("plan: the other dispatchers of the same repositories", () => {
  const PEERS: DispatchConfig = { ...CONFIG, settings: { ...SETTINGS, peers: ["ci", "lab"] } };
  const P1 = "ci-100-1-0000000a";
  const P2 = "lab-100-1-0000000b";
  const small = { labels: ["run-100-1", "small"] };
  const large = { labels: ["run-100-1", "large"] };
  const two = [job("queued", { jobId: 1 }), job("queued", { jobId: 2 })];

  const rows: readonly (readonly [string, readonly SourceJob[], readonly SourceRunner[], readonly string[], number])[] = [
    ["a free registration of a peer covers a job", [job("queued")], [runner(P1, small)], [], 1],
    ["a connected registration of a peer with no job covers a job", [job("queued")], [runner(P1, { ...small, online: true })], [], 1],
    ["each peer of the list covers a job", two, [runner(P1, { ...small, runnerId: 1 }), runner(P2, { ...small, runnerId: 2 })], [], 2],
    ["one registration covers one job", two, [runner(P1, small)], ["small"], 1],
    ["a registration that the view shows two times covers one job", two, [runner(P1, small), runner(P1, small)], ["small"], 1],
    ["a busy registration of a peer covers no job", [job("queued")], [runner(P1, { ...small, online: true, busy: true })], ["small"], 0],
    ["a registration for a different run covers no job", [job("queued")], [runner("ci-101-1-0000000a", small)], ["small"], 0],
    ["a registration for a different try covers no job", [job("queued")], [runner("ci-100-2-0000000a", small)], ["small"], 0],
    ["a registration of a prefix that is not in the list covers no job", [job("queued")], [runner("other-100-1-0000000a", small)], ["small"], 0],
    ["a registration with no job to cover counts no job", [job("in_progress", { runner: "x" })], [runner(P1, small)], [], 0],
    ["a small registration covers no large job", [job("queued", large)], [runner(P1, small)], ["large"], 0],
    ["a large registration covers the large job only", [job("queued"), job("queued", { jobId: 2, ...large })], [runner(P1, large)], ["small"], 1],
    ["a registration of a size that is not in the settings covers no job", [job("queued")], [runner(P1, { labels: ["run-100-1", "huge"] })], ["small"], 0],
    ["a registration with no labels covers the first size that wants a machine", [job("queued", large)], [runner(P1)], [], 1],
    ["a registration with no labels covers one job of one size", [job("queued"), job("queued", { jobId: 2, ...large })], [runner(P1)], ["large"], 1],
  ];
  // Each row also has one more small job, and one more free small registration of a peer that covers it.
  // Thus a plan that does not count the registrations of the peers makes one machine too many in each row.
  const more = job("queued", { jobId: 99 });
  const cover = runner("ci-100-1-00000063", { ...small, runnerId: 99 });
  const planOf = (jobs: readonly SourceJob[], runners: readonly SourceRunner[]): Plan =>
    plan(EMPTY_STATE, seen({ runs: [run([...jobs, more])], runners: [...runners, cover] }), PEERS);
  describe("the machines", () => {
    for (const [name, jobs, runners, sizes] of rows) {
      it(name, () => {
        const result = planOf(jobs, runners);
        expect(result.makes.map((each) => each.size)).toEqual(sizes);
        expect(result.waits).toEqual([]);
        expect(result.removals).toEqual([]);
      });
    }
  });
  describe("the count", () => {
    for (const [name, jobs, runners, , covered] of rows) {
      it(name, () => {
        expect(planOf(jobs, runners).covered).toBe(covered + 1);
      });
    }
  });

  // The times make and register of the tests are 60 s each. Thus a registration with no connection covers a job for 120 s.
  describe("the time of a registration with no connection", () => {
    const one = [run([job("queued")])];
    const at = (state: DispatchState, now: number, runners: readonly SourceRunner[], runs: readonly SourceRun[] | null = one): Plan =>
      plan(state, seen({ now, runs, runners }), PEERS);
    const sight = (time: number): unknown => [{ scope: `repository ${REPO}`, runnerId: 7, at: time }];

    it("covers a job for the times make and register after its first sight, and then the job gets a machine", () => {
      const first = at(EMPTY_STATE, 1000, [runner(P1, small)]);
      expect(first.makes).toEqual([]);
      expect(first.state.peers).toEqual(sight(1000));
      const last = at(first.state, 120_999, [runner(P1, small)]);
      expect(last.makes).toEqual([]);
      const late = at(last.state, 121_000, [runner(P1, small)]);
      expect(late.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
      expect(late.covered).toBe(0);
      // The registration stays in the memory with its time. Thus it does not cover the job again, and the plan does not remove it.
      expect(late.state.peers).toEqual(sight(1000));
      expect(late.removals).toEqual([]);
      expect(at(late.state, 126_000, [runner(P1, small)]).makes).toHaveLength(1);
    });

    it("has no end for a registration that is connected", () => {
      const first = at(EMPTY_STATE, 0, [runner(P1, small)]);
      expect(at(first.state, 900_000, [runner(P1, { ...small, online: true })]).makes).toEqual([]);
    });

    it("also ends for a registration with no labels", () => {
      const first = at(EMPTY_STATE, 0, [runner(P1)]);
      expect(first.makes).toEqual([]);
      expect(at(first.state, 120_000, [runner(P1)]).makes).toHaveLength(1);
    });

    it("starts for each registration at its own first sight", () => {
      const pair = [run(two)];
      const old = runner(P1, { ...small, runnerId: 1 });
      const first = at(EMPTY_STATE, 0, [old], pair);
      const next = at(first.state, 60_000, [old, runner(P2, { ...small, runnerId: 2 })], pair);
      expect(next.makes).toEqual([]);
      expect(at(next.state, 120_000, [old, runner(P2, { ...small, runnerId: 2 })], pair).makes).toHaveLength(1);
    });

    it("keeps the time when the pass did not see the repository, and drops a registration that is not there", () => {
      const first = at(EMPTY_STATE, 0, [runner(P1, small)]);
      const blind = at(first.state, 60_000, [], null);
      expect(blind.state.peers).toEqual(sight(0));
      expect(at(blind.state, 120_000, [runner(P1, small)]).makes).toHaveLength(1);
      expect(at(first.state, 60_000, []).state.peers).toEqual([]);
    });

    it("has no memory of the registrations without the field peers", () => {
      expect("peers" in plan(EMPTY_STATE, seen({ runs: one, runners: [runner(P1, small)] }), CONFIG).state).toBe(false);
    });
  });

  it("adopts no machine of a peer, and does not count it in the capacity", () => {
    const peer = (name: string): ProviderMachine => listed(name, "operating");
    const settings = { ...PEERS.settings, capacity: 1 };
    const result = plan(EMPTY_STATE, seen({ runs: [run([job("queued")])], machines: [peer(P1), peer(P2)] }), { ...PEERS, settings });
    expect(result.adopted).toEqual([]);
    expect(result.destroys).toEqual([]);
    expect(result.state.lives).toEqual([]);
    expect(result.makes).toHaveLength(1);
    // A machine of its own prefix, or of a prefix that is not in the list, is adopted as before.
    const other = "other-100-1-0000000a";
    expect(plan(EMPTY_STATE, seen({ machines: [peer(P1), listed(A), listed(other)] }), PEERS).adopted).toEqual([A, other]);
  });

  it("counts no registration of another prefix without the field peers, and gives no count", () => {
    const result = plan(EMPTY_STATE, seen({ runs: [run([job("queued")])], runners: [runner(P1, small)] }), CONFIG);
    expect(result.makes).toHaveLength(1);
    expect("covered" in result).toBe(false);
  });

  it("adds the own machines that wait to the registrations of the peers", () => {
    const three = [...two, job("queued", { jobId: 3 })];
    const runners = [runner(A, { runnerId: 1 }), runner(P1, { ...small, runnerId: 2 })];
    const result = plan(memory(life(A, "made")), seen({ runs: [run(three)], runners, machines: [listed(A)] }), PEERS);
    expect(result.makes).toHaveLength(1);
    expect(result.covered).toBe(1);
  });

  it("keeps its own machine when a peer has a machine for the same job, because the peer also keeps its machine", () => {
    // If each dispatcher ended its machine for the machine of the other, the job would get no machine.
    const runners = [runner(A, { runnerId: 1 }), runner(P1, { ...small, runnerId: 2 })];
    const result = plan(memory(life(A, "made")), seen({ runs: [run([job("queued")])], runners, machines: [listed(A)] }), PEERS);
    expect(events(result)).toEqual([]);
    expect(result.makes).toEqual([]);
    expect(result.covered).toBe(0);
  });

  it("never removes a registration of a peer, also when it has no job, no run and no machine", () => {
    const runners = [runner(P1, { ...small, runnerId: 1 }), runner(P2, { runnerId: 2, online: true }), runner("ci-999-1-0000000c", { runnerId: 3 }), runner(A, { runnerId: 4 })];
    const result = plan(EMPTY_STATE, seen({ runs: [], runners, machines: [] }), PEERS);
    expect(result.removals).toEqual([{ repository: REPO, runnerId: 4, name: A }]);
  });
});

describe("plan: the time after", () => {
  const AFTER: DispatchConfig = { ...CONFIG, settings: { ...SETTINGS, after: 30 } };
  const BOTH: DispatchConfig = { ...CONFIG, settings: { ...SETTINGS, peers: ["ci"], after: 30 } };
  const one = [run([job("queued")])];
  const two = [run([job("queued"), job("queued", { jobId: 2 })])];
  const text = "The job did not wait for the time after of the settings yet.";

  it("makes no machine before the time, and one machine at the time", () => {
    const first = plan(EMPTY_STATE, seen({ now: 1000, runs: one }), AFTER);
    expect(first.makes).toEqual([]);
    expect(first.waits).toEqual([{ run: KEY, jobs: 1, reason: "after", text }]);
    expect(first.wanted).toEqual([{ run: KEY, rank: 1, jobs: 1, line: null }]);
    expect(first.state.queued).toEqual([{ run: KEY, jobId: 1, at: 1000 }]);
    const before = plan(first.state, seen({ now: 30_999, runs: one }), AFTER);
    expect(before.makes).toEqual([]);
    expect(before.waits.map((each) => each.reason)).toEqual(["after"]);
    const at = plan(before.state, seen({ now: 31_000, runs: one }), AFTER);
    expect(at.makes).toEqual([{ run: KEY, size: "small", jobId: 1 }]);
    expect(at.waits).toEqual([]);
  });

  it("makes a machine at once with the time 0, and has no memory of the jobs without the field", () => {
    expect(plan(EMPTY_STATE, seen({ runs: one }), { ...CONFIG, settings: { ...SETTINGS, after: 0 } }).makes).toHaveLength(1);
    const without = plan(EMPTY_STATE, seen({ runs: one }), CONFIG);
    expect(without.makes).toHaveLength(1);
    expect("queued" in without.state).toBe(false);
  });

  it("drops a job that is not in the queue from the memory, and starts its time again when it comes back", () => {
    const first = plan(EMPTY_STATE, seen({ now: 0, runs: one }), AFTER);
    const started = plan(first.state, seen({ now: 10_000, runs: [run([job("in_progress", { runner: "x" })])] }), AFTER);
    expect(started.state.queued).toEqual([]);
    const again = plan(started.state, seen({ now: 40_000, runs: one }), AFTER);
    expect(again.makes).toEqual([]);
    expect(again.state.queued).toEqual([{ run: KEY, jobId: 1, at: 40_000 }]);
  });

  it("drops the job of a run that ended, and the job of a repository that is not served", () => {
    const first = plan(EMPTY_STATE, seen({ now: 0, runs: one }), AFTER);
    expect(plan(first.state, seen({ now: 5000, runs: [] }), AFTER).state.queued).toEqual([]);
    expect(plan(first.state, { now: 5000, stopped: false, views: [], machines: [] }, AFTER).state.queued).toEqual([]);
  });

  it("keeps the time of a job when the pass did not see its repository", () => {
    const first = plan(EMPTY_STATE, seen({ now: 0, runs: one }), AFTER);
    const blind = plan(first.state, seen({ now: 10_000, runs: null }), AFTER);
    expect(blind.state.queued).toEqual([{ run: KEY, jobId: 1, at: 0 }]);
    expect(plan(blind.state, seen({ now: 30_000, runs: one }), AFTER).makes).toHaveLength(1);
  });

  it("keeps the time of a job that a partial list leaves out, and drops a job that the list shows with a runner", () => {
    const first = plan(EMPTY_STATE, seen({ now: 0, runs: two }), AFTER);
    const short = plan(first.state, seen({ now: 10_000, runs: [partialRun([job("in_progress", { jobId: 2, runner: "x" })])] }), AFTER);
    expect(short.state.queued).toEqual([{ run: KEY, jobId: 1, at: 0 }]);
    expect(short.makes).toEqual([]);
    expect(plan(short.state, seen({ now: 30_000, runs: one }), AFTER).makes).toHaveLength(1);
  });

  it("makes a machine only for the job that waited for the time", () => {
    const first = plan(EMPTY_STATE, seen({ now: 0, runs: one }), AFTER);
    const later = plan(first.state, seen({ now: 20_000, runs: two }), AFTER);
    expect(later.waits).toEqual([{ run: KEY, jobs: 2, reason: "after", text }]);
    const at = plan(later.state, seen({ now: 30_000, runs: two }), AFTER);
    expect(at.makes).toHaveLength(1);
    expect(at.waits).toEqual([{ run: KEY, jobs: 1, reason: "after", text }]);
  });

  it("gives a registration of a peer to the oldest job, thus a new job gets no machine before its time", () => {
    const first = plan(EMPTY_STATE, seen({ now: 0, runs: one }), BOTH);
    const at = plan(first.state, seen({ now: 30_000, runs: two, runners: [runner("ci-100-1-0000000a", { labels: ["run-100-1", "small"] })] }), BOTH);
    expect(at.makes).toEqual([]);
    expect(at.covered).toBe(1);
    expect(at.waits).toEqual([{ run: KEY, jobs: 1, reason: "after", text }]);
  });

  it("gives the reason of the stop switch before the reason after", () => {
    const result = plan(EMPTY_STATE, seen({ runs: one, stopped: true }), AFTER);
    expect(result.waits.map((each) => [each.reason, each.jobs])).toEqual([["stop", 1]]);
    expect(result.state.queued).toHaveLength(1);
  });

  it("does not hold a run of a later line of the first list", () => {
    const runs = [...one, run([job("queued", { runId: 101 })], 101)];
    const state: DispatchState = { ...EMPTY_STATE, queued: [{ run: { ...KEY, runId: 101 }, jobId: 1, at: 0 }] };
    const first = parseFirstList(`${REPO} run:100\n${REPO} run:101`).entries;
    expect(first).toHaveLength(2);
    const result = plan(state, { ...seen({ now: 30_000, runs }), first }, AFTER);
    expect(result.makes.map((each) => each.run.runId)).toEqual([101]);
  });
});

describe("plan: random views with peers", () => {
  it("makes at most the queued jobs, minus the own machines that wait, minus the free registrations of the peers", async () => {
    const size = fc.constantFrom("small", "large");
    const runs = fc.constantFrom(100, 101);
    const oneJob = fc.record({ runId: runs, size, status: fc.constantFrom<JobStatus>("queued", "queued", "in_progress", "completed") });
    const oneRunner = fc.record({ prefix: fc.constantFrom("ci", "lab", "other"), runId: runs, size, busy: fc.boolean(), online: fc.boolean(), labelled: fc.boolean(), old: fc.boolean() });
    const oneLife = fc.record({ runId: runs, size, state: fc.constantFrom<MachineState>("asked", "made", "registered") });
    const after = fc.option(fc.constantFrom(0, 30), { nil: undefined });
    const hex = (index: number): string => index.toString(16).padStart(8, "0");
    let made = 0;
    let covers = 0;
    await fc.assert(
      fc.property(fc.array(oneJob, { maxLength: 8 }), fc.array(oneRunner, { maxLength: 6 }), fc.array(oneLife, { maxLength: 4 }), after, (jobs, peers, lives, wait) => {
        const settings: DispatchSettings = { ...SETTINGS, capacity: 100, peers: ["ci", "lab"], ...(wait === undefined ? {} : { after: wait }) };
        const views = [100, 101].map((runId) =>
          run(
            jobs.flatMap((each, index) => (each.runId === runId ? [job(each.status, { jobId: index + 1, runId, labels: [`run-${runId}-1`, each.size], runner: each.status === "queued" ? null : "x" })] : [])),
            runId,
          ),
        );
        const own = lives.map((each, index) => life(`rd-${each.runId}-1-${hex(index)}`, each.state, 0, { runId: each.runId, size: each.size }));
        const runners = [
          ...own.map((each, index) => runner(each.machine.name, { runnerId: index + 1, online: each.life.state === "registered" })),
          ...peers.map((each, index) =>
            runner(`${each.prefix}-${each.runId}-1-${hex(index)}`, {
              runnerId: index + 100,
              busy: each.busy,
              online: each.online,
              ...(each.labelled ? { labels: ["self-hosted", `run-${each.runId}-1`, each.size] } : {}),
            }),
          ),
        ];
        const machines = own.map((each) => listed(each.machine.name, each.life.state === "asked" ? "making" : "operating", each.machine));
        // The memory saw each old registration first before the times make and register. The pass sees each other registration first.
        const sights = peers.flatMap((each, index) => (each.old ? [{ scope: `repository ${REPO}`, runnerId: index + 100, at: -120_000 }] : []));
        const result = plan({ ...memory(...own), peers: sights }, seen({ runs: views, runners, machines }), { ...CONFIG, settings });
        for (const runId of [100, 101]) {
          const free = peers.filter((each) => each.runId === runId && !each.busy && each.prefix !== "other" && (each.online || !each.old));
          let room = 0;
          for (const name of SETTINGS.sizes) {
            const queued = jobs.filter((each) => each.runId === runId && each.status === "queued" && each.size === name).length;
            const waiting = lives.filter((each) => each.runId === runId && each.size === name).length;
            const sized = free.filter((each) => each.labelled && each.size === name).length;
            const most = Math.max(0, queued - waiting - sized);
            room += most;
            expect(result.makes.filter((each) => each.run.runId === runId && each.size === name).length).toBeLessThanOrEqual(most);
          }
          const count = result.makes.filter((each) => each.run.runId === runId).length;
          const most = Math.max(0, room - free.filter((each) => !each.labelled).length);
          // With no time after, the plan also makes each machine that the jobs need.
          if (wait === 30) expect(count).toBe(0);
          else expect(count).toBe(most);
          made += count;
        }
        covers += result.covered ?? 0;
        expect(result.removals.every((each) => parseMachineName("rd", each.name) !== null)).toBe(true);
      }),
      { numRuns: 2000, seed: 20261216 },
    );
    // The random views reach the two cases.
    expect(made).toBeGreaterThan(0);
    expect(covers).toBeGreaterThan(0);
  });
});
