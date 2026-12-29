import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isLostJob, LOST_WAIT_MS, lostMachines, lostMachineText, machineJobsOfPages, SAME_LOSS_MS, type JobMemory, type MachineJob } from "./lost-machines.ts";

/** This list has the jobs of one run: the name, the runner, the result, the start and the end. The machine of `shard-4` went away. */
type Row = readonly [string, string, string, string, string];
const RUN: readonly Row[] = [
  ["lint", "rda-100-1-dcfe2af0", "success", "10:18:50", "10:19:57"],
  ["pull", "rdb-100-1-153c2da6", "success", "10:19:38", "10:19:51"],
  ["shard-3", "rdb-100-1-963bd0ef", "success", "10:19:38", "10:24:46"],
  ["shard-2", "rdb-100-1-f196f551", "success", "10:27:02", "10:33:41"],
  ["shard-6", "rda-100-1-9564806b", "success", "10:26:41", "10:31:15"],
  ["shard-4", "rda-100-1-13f04ce2", "failure", "10:29:08", "10:41:09"],
  ["shard-1", "rda-100-1-c433a2ac", "success", "10:33:37", "10:39:59"],
];

/** This function gives one job as the API gives it. A failed job here has a step with no result, as after a loss of its machine. */
const raw = ([name, runner, conclusion, start, end]: Row): Record<string, unknown> => ({
  name,
  runner_name: runner,
  conclusion,
  started_at: `2026-12-23T${start}Z`,
  completed_at: `2026-12-23T${end}Z`,
  steps: [{ name: "Set up job", conclusion: "success" }, { name: "Tests", conclusion: conclusion === "failure" ? null : "success" }],
});
const jobsOf = (rows: readonly Row[]): readonly MachineJob[] => machineJobsOfPages([{ total_count: rows.length, jobs: rows.map(raw) }]).jobs;
const run = jobsOf(RUN);
/** This function gives the run with one more lost machine, approximately at the time of the first one. */
const withLost = (name: string, runner: string, rows: readonly Row[] = RUN): readonly MachineJob[] => jobsOf([...rows, [name, runner, "failure", "10:28:00", "10:41:30"]]);
const over = (): JobMemory => ({ peakMb: 7374, limitMb: 6144 });

describe("machineJobsOfPages", () => {
  it("takes the jobs with a runner and an end one time, and counts only the wrong entries", () => {
    const [first, second] = RUN as [Row, Row];
    const reading = machineJobsOfPages([
      { jobs: [raw(first), { ...raw(second), runner_name: null, conclusion: "skipped" }, { ...raw(second), conclusion: null, completed_at: null }] },
      { jobs: [raw(first), { ...raw(second), completed_at: "x" }, { ...raw(second), name: 7 }, null] },
      { message: "Not Found" },
      "x",
    ]);
    expect(reading.jobs).toEqual([
      { name: "lint", runner: "rda-100-1-dcfe2af0", conclusion: "success", started: Date.parse("2026-12-23T10:18:50Z"), completed: Date.parse("2026-12-23T10:19:57Z"), steps: ["success", "success"] },
    ]);
    expect(reading.bad).toBe(5);
  });

  it("reads a job with no list of steps", () => {
    const reading = machineJobsOfPages([{ jobs: [{ ...raw(RUN[0] as Row), steps: null }] }]);
    expect(reading.jobs.map((job) => job.steps)).toEqual([[]]);
  });
});

describe("isLostJob", () => {
  it("finds the failed job with no failed step and with a step that did not end", () => {
    expect(run.filter(isLostJob).map((job) => job.name)).toEqual(["shard-4"]);
  });

  it("refuses a failed step, a canceled job and a job whose steps all ended", () => {
    const [job] = run as [MachineJob];
    expect(isLostJob({ ...job, conclusion: "failure", steps: ["success", "failure", null] })).toBe(false);
    expect(isLostJob({ ...job, conclusion: "cancelled", steps: ["success", null] })).toBe(false);
    expect(isLostJob({ ...job, conclusion: "failure", steps: ["success"] })).toBe(false);
  });
});

describe("lostMachines", () => {
  it("gives the memory when the host stayed up and the job was over its limit", () => {
    const lost = lostMachines(run, { memoryOf: (job) => (job.name === "shard-4" ? over() : undefined) });
    expect(lost.map(({ job, runner, cause }) => [job, runner, cause])).toEqual([["shard-4", "rda-100-1-13f04ce2", "memory"]]);
    expect(lost.map(lostMachineText)).toEqual([
      "the runner machine rda-100-1-13f04ce2 of shard-4 went away at approximately 10:31 UTC, and the probable cause is the memory: the host rda stayed up, because it ran shard-1, and the job used up to 7374 MB of memory in the last run with a reading, and its limit is 6144 MB",
    ]);
  });

  it("does not know the cause when the job kept its limit, or when there is no reading", () => {
    expect(lostMachines(run, { memoryOf: () => ({ peakMb: 6144, limitMb: 6144 }) }).map((each) => each.cause)).toEqual(["unknown"]);
    expect(lostMachines(run).map(lostMachineText)[0]).toMatch(/the cause is not known: .*there is no reading of the memory of this job$/);
  });

  it("tells that no other job shows if the host stayed up", () => {
    const alone = jobsOf(RUN.filter(([name]) => name === "shard-4"));
    expect(lostMachines(alone, { memoryOf: over })).toMatchObject([{ cause: "memory", why: expect.stringMatching(/^no other job shows if the host rda stayed up, and /) as string }]);
  });

  it("gives the network when machines of two hosts went away together", () => {
    expect(lostMachines(withLost("shard-8", "rdb-100-1-aaaaaaaa"), { memoryOf: over }).map((each) => each.cause)).toEqual(["network", "network"]);
  });

  it("gives the power when two machines of one host went away and no job of the host went on", () => {
    const quiet = RUN.filter(([, runner, conclusion]) => conclusion === "failure" || runner.startsWith("rdb"));
    expect(lostMachines(withLost("shard-9", "rda-100-1-aaaaaaaa", quiet), { memoryOf: over }).map((each) => each.cause)).toEqual(["power", "power"]);
    // The host went on with other jobs, thus its power had no cut.
    expect(lostMachines(withLost("shard-9", "rda-100-1-aaaaaaaa")).map((each) => each.cause)).toEqual(["unknown", "unknown"]);
  });

  it("uses the host that the caller gives for a runner", () => {
    const one = lostMachines(withLost("shard-8", "rdb-100-1-aaaaaaaa", RUN.filter(([, , conclusion]) => conclusion === "failure")), { hostOf: () => "node-1" });
    expect(one).toMatchObject([{ cause: "power", why: "2 machines of the host node-1 went away at the same time, and no job of the host went on" }, { cause: "power" }]);
  });

  it("gives one record for each lost job in its order, and a time in the job, for each run", async () => {
    const row = fc.record({
      name: fc.constantFrom("a", "b", "c", "d"),
      runner: fc.constantFrom("rda-1-1-00000001", "rda-1-1-00000002", "rdb-1-1-00000003", "other"),
      conclusion: fc.constantFrom("success", "failure", "cancelled"),
      started: fc.integer({ min: 0, max: 3_600_000 }),
      time: fc.integer({ min: 0, max: 3_600_000 }),
      steps: fc.array(fc.constantFrom("success", "failure", null), { maxLength: 3 }),
    });
    const causes = new Set<string>();
    await fc.assert(
      fc.property(fc.array(row, { maxLength: 6 }), fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }), (rows, peakMb) => {
        const jobs: readonly MachineJob[] = rows.map(({ time, ...rest }) => ({ ...rest, completed: rest.started + time }));
        const found = lostMachines(jobs, { memoryOf: () => (peakMb === undefined ? undefined : { peakMb, limitMb: 5 }) });
        const expected = jobs.filter(isLostJob);
        expect(found.map((each) => [each.job, each.runner])).toEqual(expected.map((job) => [job.name, job.runner]));
        found.forEach((each, index) => {
          const job = expected[index] as MachineJob;
          expect([each.at >= job.started, each.at <= job.completed, job.completed - each.at <= LOST_WAIT_MS]).toEqual([true, true, true]);
          if (each.cause === "memory") expect(peakMb).toBeGreaterThan(5);
          // The two causes of more than one machine need a second loss near the first one.
          if (each.cause === "power" || each.cause === "network") expect(found.filter((other) => Math.abs(other.at - each.at) <= SAME_LOSS_MS).length).toBeGreaterThan(1);
          causes.add(each.cause);
        });
      }),
      { seed: 1225, numRuns: 1000 },
    );
    expect([...causes].sort()).toEqual(["memory", "network", "power", "unknown"]);
  });
});
