import { callerOf, metricsInterceptor, tracingInterceptor, type InvocationSpan } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { measuresModule } from "./double-starts.ts";
import { LOST_MACHINES_PATH, lostMachinesOfPages, type LostMachinesReport } from "./lost-machines.ts";

const job = (name: string, runner: string, conclusion: string, start: string, end: string) => ({
  name,
  runner_name: runner,
  conclusion,
  started_at: `2026-12-23T${start}Z`,
  completed_at: `2026-12-23T${end}Z`,
  steps: [{ conclusion: "success" }, { conclusion: conclusion === "failure" ? null : "success" }],
});
const PAGES = [{ jobs: [job("shard-1", "rda-100-1-c433a2ac", "success", "10:30:00", "10:39:59")] }, { jobs: [job("shard-4", "rda-100-1-13f04ce2", "failure", "10:29:08", "10:41:09"), {}] }];
const MEMORY = [{ job: "shard-4", peakMb: 7374, limitMb: 6144 }];

describe("the procedure measures.lostMachines", () => {
  it("gives each lost machine with its cause and its text in one typed call", async () => {
    const answer = await callerOf(measuresModule())<LostMachinesReport>([...LOST_MACHINES_PATH], { pages: PAGES, memory: MEMORY });
    expect(answer).toEqual(lostMachinesOfPages(PAGES, MEMORY));
    expect(answer).toMatchObject({ jobs: 2, bad: 1, lost: [{ job: "shard-4", runner: "rda-100-1-13f04ce2", at: Date.parse("2026-12-23T10:31:39Z"), cause: "memory" }] });
    expect(answer.lost[0]?.text).toContain("the probable cause is the memory");
  });

  it("does not know the cause with no memory of the job, and gives an empty list for a run with no loss", async () => {
    const call = callerOf(measuresModule());
    expect((await call<LostMachinesReport>([...LOST_MACHINES_PATH], { pages: PAGES })).lost.map((each) => each.cause)).toEqual(["unknown"]);
    expect(await call([...LOST_MACHINES_PATH], { pages: PAGES.slice(0, 1) })).toEqual({ lost: [], jobs: 1, bad: 0 });
  });

  it("refuses a call with no page and a memory with a wrong field", async () => {
    const call = callerOf(measuresModule());
    await expect(call([...LOST_MACHINES_PATH], { pages: [] })).rejects.toThrow();
    await expect(call([...LOST_MACHINES_PATH], { pages: PAGES, memory: [{ job: "shard-4", peakMb: "7374", limitMb: 6144 }] })).rejects.toThrow();
  });

  it("makes one span for each call, and counts the calls and the errors", async () => {
    const spans: InvocationSpan[] = [];
    const metrics = metricsInterceptor();
    const options = { interceptors: [tracingInterceptor({ onSpan: (span: InvocationSpan) => spans.push(span) }), metrics.interceptor] };
    const call = callerOf(measuresModule());
    await call([...LOST_MACHINES_PATH], { pages: PAGES }, options);
    await expect(call([...LOST_MACHINES_PATH], {}, options)).rejects.toThrow();
    expect(spans.map((span) => [span.key, span.status])).toEqual([["measures.lostMachines", "ok"], ["measures.lostMachines", "error"]]);
    expect(metrics.snapshot()["measures.lostMachines"]).toMatchObject({ calls: 2, errors: 1 });
  });
});
