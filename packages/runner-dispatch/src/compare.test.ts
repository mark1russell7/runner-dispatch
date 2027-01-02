import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareRunners, jobsOfPages, RUNNER_COMPARISON_FORMAT, type ComparedJob } from "./compare.ts";

const KINDS = { oneJob: "one-job", stays: "stays" };
const START = Date.parse("2026-12-21T10:00:00Z");

/** This function gives a job as the API of GitHub gives it. The times are seconds after `START`. */
const raw = (id: number, label: string, change: Readonly<Record<string, unknown>> = {}, [queued, started, completed]: readonly [number, number, number] = [0, 5, 65]) => ({
  id,
  run_url: "https://api.github.com/repos/octo/app/actions/runs/100",
  head_sha: "a".repeat(40),
  workflow_name: "CI",
  name: "test",
  labels: ["self-hosted", label],
  status: "completed",
  conclusion: "success",
  created_at: new Date(START + queued * 1000).toISOString(),
  started_at: new Date(START + started * 1000).toISOString(),
  completed_at: new Date(START + completed * 1000).toISOString(),
  ...change,
});
const jobsOf = (...entries: readonly unknown[]): readonly ComparedJob[] => jobsOfPages([{ total_count: entries.length, jobs: entries }]).jobs;

describe("jobsOfPages", () => {
  it("takes each completed job one time, and counts the other entries", () => {
    const reading = jobsOfPages([
      { jobs: [raw(1, "one-job"), raw(2, "stays")] },
      { jobs: [raw(2, "stays"), raw(3, "stays", { status: "in_progress", conclusion: null, completed_at: null }), raw(4, "stays", { run_url: "" }), raw(5, "stays", {}, [9, 5, 65]), null] },
      { message: "Not Found" },
    ]);
    expect(reading.jobs.map((job) => job.id)).toEqual([1, 2]);
    expect(reading.bad).toBe(5);
    expect(reading.jobs[0]).toEqual({
      id: 1, repository: "octo/app", commit: "a".repeat(40), workflow: "CI", name: "test", labels: ["self-hosted", "one-job"],
      queued: START, started: START + 5000, completed: START + 65_000, conclusion: "success",
    });
  });
});

describe("compareRunners", () => {
  it("compares the same job of the same commit, and tells the jobs with no partner", () => {
    const comparison = compareRunners(jobsOf(
      raw(1, "one-job", {}, [0, 20, 80]), raw(2, "stays", {}, [0, 5, 75]),
      raw(3, "one-job", { name: "lint" }, [0, 30, 40]), raw(4, "stays", { name: "lint" }, [0, 5, 25]),
      raw(5, "one-job", { name: "build" }), raw(6, "stays", { head_sha: "b".repeat(40) }), raw(7, "stays", { workflow_name: "Docs" }),
    ), KINDS);
    expect(comparison).toMatchObject({ format: RUNNER_COMPARISON_FORMAT, pairs: 2, commits: 1, alone: { oneJob: 1, stays: 2 }, different: [] });
    expect(comparison.wait).toMatchObject({ oneJob: 25_000, stays: 5000, difference: 20_000 });
    expect(comparison.run).toMatchObject({ oneJob: 35_000, stays: 45_000, difference: -10_000 });
  });

  it("lists each pair with two different results, and does not use its time on the runner", () => {
    const comparison = compareRunners(jobsOf(raw(1, "one-job", { conclusion: "failure" }), raw(2, "stays")), KINDS);
    expect(comparison.different).toEqual([{ repository: "octo/app", commit: "a".repeat(40), workflow: "CI", name: "test", oneJob: "failure", stays: "success" }]);
    expect(comparison.run).toBeNull();
    expect(comparison.wait).not.toBeNull();
  });

  it("uses the first job of each kind, and no canceled job", () => {
    const comparison = compareRunners(jobsOf(
      raw(1, "stays", { conclusion: "cancelled" }, [0, 1, 2]), raw(3, "stays", { conclusion: "failure" }, [50, 55, 60]), raw(2, "stays", {}, [10, 12, 72]), raw(4, "one-job"),
    ), KINDS);
    expect(comparison).toMatchObject({ pairs: 1, different: [] });
    expect(comparison.wait?.stays).toBe(2000);
  });

  it("gives no time with no pair, and refuses one label for the two kinds", () => {
    expect(compareRunners([], KINDS)).toEqual({ format: RUNNER_COMPARISON_FORMAT, pairs: 0, commits: 0, alone: { oneJob: 0, stays: 0 }, period: null, wait: null, run: null, different: [] });
    expect(() => compareRunners([], { oneJob: "x", stays: "X" })).toThrow(RangeError);
  });

  it("gives the period of the pairs, and a job with no partner does not change it", () => {
    const comparison = compareRunners(jobsOf(
      raw(1, "one-job", {}, [10, 20, 80]), raw(2, "stays", {}, [30, 35, 75]),
      raw(3, "one-job", { name: "lint" }, [600, 605, 640]), raw(4, "stays", { name: "lint" }, [500, 505, 525]),
      raw(5, "one-job", { name: "alone" }, [9000, 9005, 9065]),
    ), KINDS);
    expect(comparison.period).toEqual({ from: START + 10_000, to: START + 600_000 });
  });

  it("compares the machines from a spare apart from the new clones, and counts the machines with no record", () => {
    const jobs = jobsOf(
      raw(1, "one-job", { name: "a", runner_name: "rd-1" }, [0, 4, 64]), raw(2, "stays", { name: "a", runner_name: "old" }, [0, 2, 62]),
      raw(3, "one-job", { name: "b", runner_name: "rd-2" }, [0, 40, 100]), raw(4, "stays", { name: "b", runner_name: "old" }, [0, 2, 62]),
      raw(5, "one-job", { name: "c", runner_name: "rd-3", conclusion: "failure" }, [0, 6, 10]), raw(6, "stays", { name: "c", runner_name: "old" }, [0, 2, 62]),
      raw(7, "one-job", { name: "d", runner_name: "rd-9" }, [0, 90, 99]), raw(8, "stays", { name: "d", runner_name: "old" }, [0, 2, 62]),
      raw(9, "one-job", { name: "e", runner_name: null }, [0, 90, 99]), raw(10, "stays", { name: "e", runner_name: "old" }, [0, 2, 62]),
    );
    const { starts, pairs, different } = compareRunners(jobs, KINDS, [{ machine: "rd-1", asked: 1, spare: true }, { machine: "rd-2", asked: 1 }, { machine: "rd-3", asked: null, spare: true }]);
    expect(pairs).toBe(5);
    expect(different).toHaveLength(1);
    expect(starts).toMatchObject({
      spare: { pairs: 2, different: 1, wait: { oneJob: 5000, stays: 2000, difference: 3000 }, run: { difference: 0 } },
      fresh: { pairs: 1, different: 0, wait: { difference: 38_000 }, run: { difference: 0 } },
      unknown: 2,
    });
    expect(compareRunners(jobs, KINDS)).not.toHaveProperty("starts");
    expect(compareRunners(jobs, KINDS, []).starts).toEqual({ spare: { pairs: 0, different: 0, wait: null, run: null }, fresh: { pairs: 0, different: 0, wait: null, run: null }, unknown: 5 });
  });

  // A new process does not know the spares of the process before it, thus the record of an adopted machine has no mark.
  it("does not count an adopted machine with no mark as a new clone", () => {
    const jobs = jobsOf(raw(1, "one-job", { runner_name: "rd-1" }, [0, 4, 64]), raw(2, "stays"));
    expect(compareRunners(jobs, KINDS, [{ machine: "rd-1", asked: null }]).starts).toMatchObject({ spare: { pairs: 0 }, fresh: { pairs: 0 }, unknown: 1 });
  });

  // A swap of the two kinds changes the sign of each difference. The order of the jobs has no effect.
  it("is the same in each order of the jobs, and its difference changes its sign with the kinds", async () => {
    const pair = fc.record({ commit: fc.integer({ min: 0, max: 4 }), one: fc.integer({ min: 0, max: 300 }), stays: fc.integer({ min: 0, max: 300 }) });
    await fc.assert(
      fc.property(fc.array(pair, { minLength: 1, maxLength: 12 }), (pairs) => {
        const jobs = jobsOf(...pairs.flatMap(({ commit, one, stays }, index) => {
          const change = { head_sha: String(commit).repeat(40), name: `job ${index}` };
          return [raw(index * 2 + 1, "one-job", change, [0, one, one + 10]), raw(index * 2 + 2, "stays", change, [0, stays, stays + 10])];
        }));
        const there = compareRunners(jobs, KINDS);
        const back = compareRunners(jobs, { oneJob: "stays", stays: "one-job" });
        expect(there.pairs).toBe(pairs.length);
        expect(back.wait?.difference).toBeCloseTo(-(there.wait?.difference ?? Number.NaN), 6);
        expect(there.wait!.low).toBeLessThanOrEqual(there.wait!.high);
        expect(compareRunners([...jobs].reverse(), KINDS)).toMatchObject({ pairs: there.pairs, commits: there.commits, wait: { oneJob: there.wait!.oneJob, difference: there.wait!.difference } });
      }),
      { numRuns: 20, seed: 20261222 },
    );
  });
});
