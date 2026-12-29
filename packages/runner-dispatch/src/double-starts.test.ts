import { seedOf } from "@mark1russell7/rigor-generators";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { countDoubleStarts, dispatcherOf, DOUBLE_STARTS_FORMAT, isJobStart, lifetimeOf } from "./double-starts.ts";
import { MACHINE_MEASURE_FORMAT, type MachineMeasure } from "./measures.ts";

const REPO = "octo/app";
const SEED = seedOf("runner-dispatch/double-starts");

/** This function gives the record of a machine that a dispatcher asked for a job and that the provider made. */
const start = (machine: string, jobId: number | undefined, over: Partial<MachineMeasure> = {}): MachineMeasure => ({
  format: MACHINE_MEASURE_FORMAT,
  machine,
  size: "small",
  run: { repository: REPO, runId: 100, runAttempt: 1 },
  asked: 1_000,
  ...(jobId === undefined ? {} : { jobId }),
  made: { after: 1_000, at: 31_000 },
  registered: { after: 31_000, at: 41_000 },
  started: null,
  ended: { after: 41_000, at: 51_000 },
  end: "job.none",
  destroyed: { after: 51_000, at: 61_000 },
  ...over,
});

describe("countDoubleStarts: the fixtures", () => {
  it("gives the count 1 for one job id in the records of the two dispatchers", () => {
    const records = [start("rda-100-1-00000000", 7), start("rdb-100-1-00000000", 7), start("rda-100-1-00000001", 8)];
    expect(countDoubleStarts(records)).toEqual({
      format: DOUBLE_STARTS_FORMAT,
      dispatchers: ["rda", "rdb"],
      jobs: 2,
      count: 1,
      unproven: 1,
      doubles: [
        {
          run: { repository: REPO, runId: 100, runAttempt: 1 },
          jobId: 7,
          starts: [
            { dispatcher: "rda", machine: "rda-100-1-00000000" },
            { dispatcher: "rdb", machine: "rdb-100-1-00000000" },
          ],
        },
      ],
    });
  });

  it("gives the count 0 when no job id is in the records of the two dispatchers", () => {
    const records = [start("rda-100-1-00000000", 7), start("rdb-100-1-00000000", 8), start("rda-100-1-00000001", 9)];
    expect(countDoubleStarts(records)).toEqual({ format: DOUBLE_STARTS_FORMAT, dispatchers: ["rda", "rdb"], jobs: 3, count: 0, unproven: 0, doubles: [] });
    expect(countDoubleStarts([]).count).toBe(0);
  });

  it("counts a job one time for three dispatchers, and a machine one time when two logs have its record", () => {
    const records = [start("rda-100-1-00000000", 7), start("rdb-100-1-00000000", 7), start("rdc-100-1-00000000", 7), start("rdb-100-1-00000000", 7)];
    const count = countDoubleStarts(records);
    expect(count.count).toBe(1);
    expect(count.doubles[0]?.starts.map((each) => each.dispatcher)).toEqual(["rda", "rdb", "rdc"]);
  });

  it("does not count two machines of one dispatcher for one job: a failed machine gets a new machine", () => {
    expect(countDoubleStarts([start("rda-100-1-00000000", 7), start("rda-100-1-00000001", 7)]).count).toBe(0);
  });

  it("keeps the jobs of two repositories apart, and compares the names of a repository with no case", () => {
    const other = { repository: "octo/lib", runId: 100, runAttempt: 1 };
    expect(countDoubleStarts([start("rda-100-1-00000000", 7), start("rdb-100-1-00000000", 7, { run: other })]).count).toBe(0);
    const upper = { repository: "Octo/App", runId: 100, runAttempt: 1 };
    expect(countDoubleStarts([start("rda-100-1-00000000", 7), start("rdb-100-1-00000000", 7, { run: upper })]).count).toBe(1);
  });

  it("does not count a record with no job, an adopted machine, or a request that the provider did not make", () => {
    const rows: [string, MachineMeasure, boolean][] = [
      ["no job id", start("rdb-100-1-00000000", undefined), false],
      ["adopted", start("rdb-100-1-00000000", 7, { asked: null }), false],
      ["failed request", start("rdb-100-1-00000000", 7, { made: null, registered: null, end: "provider.failed" }), false],
      ["stopped after it was made", start("rdb-100-1-00000000", 7, { end: "provider.failed" }), true],
      ["a job", start("rdb-100-1-00000000", 7, { end: "job.completed" }), true],
    ];
    for (const [name, record, counted] of rows) {
      expect([name, isJobStart(record)]).toEqual([name, counted]);
      expect([name, countDoubleStarts([start("rda-100-1-00000000", 7), record]).count]).toEqual([name, counted ? 1 : 0]);
    }
  });

  it("gives the prefix of a machine name as its dispatcher", () => {
    expect(dispatcherOf("rda-100-1-00000000")).toBe("rda");
    expect(dispatcherOf("rda")).toBe("rda");
  });
});

/** This function gives the record of a machine that was there from one wall time to another, on a dispatcher whose clock started at `epoch`. */
const lived = (machine: string, jobId: number, from: number, to: number | null, epoch: number): MachineMeasure =>
  start(machine, jobId, { epoch, asked: from - epoch, ended: null, end: null, destroyed: to === null ? null : { after: to - epoch - 1, at: to - epoch } });

describe("countDoubleStarts: the lives of the machines", () => {
  const first = lived("rda-100-1-00000000", 7, 1_000_000, 1_060_000, 900_000);

  it("does not count two machines of two dispatchers when the first ended before the second started, although their own clocks overlap", () => {
    // On the clocks of the processes, the lives are 100 to 160 s and 100 to 130 s. On the wall clock, one ends before the other starts.
    const second = lived("rdb-100-1-00000000", 7, 1_070_000, 1_100_000, 970_000);
    expect([first.asked, second.asked]).toEqual([100_000, 100_000]);
    expect(countDoubleStarts([first, second])).toMatchObject({ count: 0, unproven: 0, jobs: 1, dispatchers: ["rda", "rdb"] });
  });

  it("counts two machines that were there at one time, although their own clocks do not overlap", () => {
    const second = lived("rdb-100-1-00000000", 7, 1_050_000, 1_100_000, 0);
    expect(countDoubleStarts([first, second])).toMatchObject({ count: 1, unproven: 0 });
  });

  it("takes a machine with no end as there until now, and the end of its work as its end when the provider still shows it", () => {
    expect(countDoubleStarts([lived("rdb-100-1-00000000", 7, 900_000, null, 0), first]).count).toBe(1);
    const done = { ...lived("rdb-100-1-00000000", 7, 900_000, null, 0), ended: { after: 940_000, at: 950_000 } };
    expect(countDoubleStarts([done, first]).count).toBe(0);
    expect(lifetimeOf(done)).toEqual({ from: 900_000, to: 950_000 });
  });

  it("keeps a pair with no wall time in the count, and tells it as not proven", () => {
    expect(countDoubleStarts([first, start("rdb-100-1-00000000", 7)])).toMatchObject({ count: 1, unproven: 1 });
    expect(lifetimeOf(start("rdb-100-1-00000000", 7))).toBeNull();
  });

  it("names only the machines that were there together with a machine of another dispatcher", () => {
    const early = lived("rda-100-1-00000001", 7, 500_000, 600_000, 400_000);
    const second = lived("rdb-100-1-00000000", 7, 1_050_000, 1_100_000, 0);
    expect(countDoubleStarts([early, first, second]).doubles[0]?.starts.map((each) => each.machine)).toEqual(["rda-100-1-00000000", "rdb-100-1-00000000"]);
  });

  it("counts the jobs with an overlap on the wall clock, for each start of the clocks", async () => {
    const life = fc.record({ prefix: fc.constantFrom("rda", "rdb"), job: fc.integer({ min: 1, max: 4 }), from: fc.integer({ min: 0, max: 100 }), length: fc.integer({ min: 1, max: 40 }) });
    await fc.assert(
      fc.property(fc.array(life, { maxLength: 12 }), fc.integer({ min: 0, max: 1e6 }), fc.integer({ min: 0, max: 1e6 }), (rows, a, b) => {
        const list = rows.map((row, at) => lived(`${row.prefix}-100-1-${String(at).padStart(8, "0")}`, row.job, row.from + 1e6, row.from + 1e6 + row.length, row.prefix === "rda" ? a : b));
        const pairs = rows.flatMap((x) => rows.filter((y) => x.prefix < y.prefix && x.job === y.job && x.from < y.from + y.length && y.from < x.from + x.length).map(() => x.job));
        expect(countDoubleStarts(list).count).toBe(new Set(pairs).size);
      }),
      { seed: SEED, numRuns: 500 },
    );
  });
});

describe("countDoubleStarts: properties", () => {
  const prefixes = ["rda", "rdb", "rdc"] as const;
  const records = fc.array(
    fc.record({ prefix: fc.constantFrom(...prefixes), suffix: fc.integer({ min: 0, max: 5 }), jobId: fc.integer({ min: 1, max: 6 }) }),
    { maxLength: 30 },
  );
  // The machine name gives the job, so that one name has one job, as in the logs.
  const toRecords = (rows: readonly { prefix: string; suffix: number; jobId: number }[]): MachineMeasure[] =>
    rows.map((row) => start(`${row.prefix}-100-1-${String(row.jobId).padStart(4, "0")}${String(row.suffix).padStart(4, "0")}`, row.jobId));

  it("counts each job id whose machines come from two prefixes or more, in each order of the records and with copies", async () => {
    await fc.assert(
      fc.property(records, fc.iterator(fc.nat(), { minLength: Number.POSITIVE_INFINITY }), (rows, picks) => {
        const list = toRecords(rows);
        const prefixesOf = new Map<number, Set<string>>();
        for (const row of rows) prefixesOf.set(row.jobId, (prefixesOf.get(row.jobId) ?? new Set()).add(row.prefix));
        const expected = [...prefixesOf.values()].filter((each) => each.size >= 2).length;
        const count = countDoubleStarts(list);
        expect(count.count).toBe(expected);
        expect(count.count).toBe(count.doubles.length);
        expect(count.jobs).toBe(prefixesOf.size);
        // A shuffled list with a copy of each record gives the same record.
        const shuffled = [...list, ...list].map((record) => ({ record, key: picks.next().value as number })).sort((a, b) => a.key - b.key);
        expect(countDoubleStarts(shuffled.map((each) => each.record))).toEqual(count);
      }),
      { seed: SEED, numRuns: 500 },
    );
  });

  it("gives the count 0 for the records of one dispatcher", async () => {
    await fc.assert(
      fc.property(records, (rows) => {
        expect(countDoubleStarts(toRecords(rows.map((row) => ({ ...row, prefix: "rda" })))).count).toBe(0);
      }),
      { seed: SEED, numRuns: 200 },
    );
  });
});
