import { callerOf, metricsInterceptor, tracingInterceptor, type InvocationSpan } from "@procedures/client";
import { describe, expect, it } from "vitest";
import type { CliIo } from "./cli.ts";
import { COMPARE_RUNNERS_PATH, comparePages, type PagesComparison } from "./compare.ts";
import { measuresModule } from "./double-starts.ts";
import { measuresMain, parseMeasuresCommand } from "./measures-cli.ts";

const job = (id: number, label: string, started: string, conclusion = "success") => ({
  id,
  run_url: "https://api.github.com/repos/octo/app/actions/runs/100",
  head_sha: "a".repeat(40),
  workflow_name: "CI",
  name: "test",
  labels: [label],
  status: "completed",
  conclusion,
  created_at: "2026-12-21T10:00:00Z",
  started_at: started,
  completed_at: "2026-12-21T10:05:00Z",
});
const PAGES = [{ jobs: [job(1, "one-job", "2026-12-21T10:00:20Z", "failure")] }, { jobs: [job(2, "stays", "2026-12-21T10:00:05Z"), {}] }];
const SPARE = {
  format: "machine-measure/1", machine: "rd-1", size: null, run: { repository: "octo/app", runId: 100, runAttempt: 1 },
  asked: null, made: null, registered: null, started: null, ended: null, end: null, destroyed: null, spare: true,
};
const LOG = `${JSON.stringify({ event: "machine-measure", record: SPARE })}\nnot JSON\n`;
const SPARE_PAGES = [{ jobs: [{ ...job(1, "one-job", "2026-12-21T10:00:20Z"), runner_name: "rd-1" }, { ...job(2, "stays", "2026-12-21T10:00:05Z"), runner_name: "old" }] }];
const KINDS = { oneJob: "one-job", stays: "stays" };

const run = async (args: readonly string[], files: Readonly<Record<string, string>>) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { env: {}, readText: async (path) => files[path] ?? Promise.reject(new Error("ENOENT")), out: (text) => out.push(text), err: (text) => err.push(text) };
  return { code: await measuresMain(args, io), out: out.join("\n"), err: err.join("\n") };
};

describe("the procedure measures.compareRunners", () => {
  it("gives the comparison in one typed call", async () => {
    const answer = await callerOf(measuresModule())<PagesComparison>([...COMPARE_RUNNERS_PATH], { pages: PAGES, ...KINDS });
    expect(answer).toEqual(comparePages(PAGES, KINDS));
    expect(answer).toMatchObject({ bad: 1, comparison: { pairs: 1, wait: { oneJob: 20_000, stays: 5000, difference: 15_000 }, run: null, different: [{ oneJob: "failure", stays: "success" }] } });
  });

  it("compares the spares apart when it gets the logs of the dispatchers", async () => {
    const answer = await callerOf(measuresModule())<PagesComparison>([...COMPARE_RUNNERS_PATH], { pages: SPARE_PAGES, ...KINDS, logs: [LOG] });
    expect(answer).toMatchObject({ bad: 0, badLines: 1, comparison: { period: { from: Date.parse("2026-12-21T10:00:00Z") }, starts: { spare: { pairs: 1, different: 0, wait: { difference: 15_000 } }, fresh: { pairs: 0, wait: null }, unknown: 0 } } });
  });

  it("refuses one label for the two kinds, and a call with no page", async () => {
    const call = callerOf(measuresModule());
    await expect(call([...COMPARE_RUNNERS_PATH], { pages: PAGES, oneJob: "x", stays: "X" })).rejects.toThrow();
    await expect(call([...COMPARE_RUNNERS_PATH], { pages: [], ...KINDS })).rejects.toThrow();
  });

  it("makes one span for each call, and counts the calls and the errors", async () => {
    const spans: InvocationSpan[] = [];
    const metrics = metricsInterceptor();
    const options = { interceptors: [tracingInterceptor({ onSpan: (span: InvocationSpan) => spans.push(span) }), metrics.interceptor] };
    const call = callerOf(measuresModule());
    await call([...COMPARE_RUNNERS_PATH], { pages: PAGES, ...KINDS }, options);
    await expect(call([...COMPARE_RUNNERS_PATH], {}, options)).rejects.toThrow();
    expect(spans.map((span) => [span.key, span.status])).toEqual([["measures.compareRunners", "ok"], ["measures.compareRunners", "error"]]);
    expect(metrics.snapshot()["measures.compareRunners"]).toMatchObject({ calls: 2, errors: 1 });
  });
});

describe("the option --compare", () => {
  const files = { "one.json": JSON.stringify(PAGES[0]), "stays.json": JSON.stringify(PAGES[1]), "bad.json": "{" };

  it("writes the comparison, with the code 0", async () => {
    const result = await run(["--compare", "one-job,stays", "one.json", "stays.json"], files);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual(comparePages(PAGES, KINDS).comparison);
    expect(result.err).toContain("does not use 1 entries");
  });

  it("reads the logs of --machines, and tells the lines that it does not use", async () => {
    const all = { "jobs.json": JSON.stringify(SPARE_PAGES[0]), "a.log": LOG };
    const result = await run(["--compare", "one-job,stays", "--machines", "a.log", "jobs.json"], all);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ pairs: 1, starts: { spare: { pairs: 1 }, unknown: 0 } });
    expect(result.err).toContain("does not use 1 lines");
    expect(await run(["--compare", "one-job,stays", "--machines", "no.log", "jobs.json"], all)).toMatchObject({ code: 1, out: "" });
  });

  it("gives the code 4 with no pair, and 1 for a file that is not JSON", async () => {
    expect((await run(["--compare", "one-job,stays", "one.json"], files)).code).toBe(4);
    expect(await run(["--compare", "one-job,stays", "bad.json"], files)).toMatchObject({ code: 1, out: "" });
  });

  it("refuses a bad command", () => {
    for (const args of [["--compare"], ["--compare", "a", "x"], ["--compare", "a,A", "x"], ["--compare", "a,b,c", "x"], ["--compare", ",b", "x"], ["--compare", "a,b"], ["--compare", "a,b", "x", "--double-starts"], ["--compare", "a,b", "x", "--level", "0.5"], ["--compare", "a,b", "x", "--machines"], ["--compare", "a,b", "x", "--machines", "--level"], ["--machines", "a.log", "x"], ["--machines", "a.log", "x", "--double-starts"]])
      expect(parseMeasuresCommand(args).kind, args.join(" ")).toBe("usage");
  });
});
