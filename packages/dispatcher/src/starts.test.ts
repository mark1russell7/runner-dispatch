import { MACHINE_MEASURE_FORMAT, type MachineMeasure } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, fakeGitHubApi, fakeProxmox, fakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { fakeClock, fakeProcess } from "@mark1russell7/service/testing";
import { callerOf, type ProcedureModule } from "@procedures/client";
import type { Meter } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { doc, NO_APPS, REPO, SECRETS, settle, wireOf } from "./fixtures.ts";
import { STATUS_PATH } from "./procedures.ts";
import { parseProgram, prepareProgram, runProgram, type LogLine, type ProgramPorts } from "./program.ts";
import { doubleStartWatch, PEERS_READ_MS, startBook, STARTS_PATH, startsProcedure } from "./starts.ts";
import { DOUBLE_STARTS_DISPATCHERS_METRIC, DOUBLE_STARTS_METRIC } from "./telemetry.ts";

/** This function gives the record of an open machine of a dispatcher for a job, on the wall clock. */
const open = (machine: string, jobId: number, over: Partial<MachineMeasure> = {}): MachineMeasure => ({
  format: MACHINE_MEASURE_FORMAT,
  machine,
  size: "small",
  run: { repository: REPO, runId: 100, runAttempt: 1 },
  asked: 1_000,
  jobId,
  epoch: 1_000_000,
  made: { after: 1_000, at: 2_000 },
  registered: null,
  started: null,
  ended: null,
  end: null,
  destroyed: null,
  ...over,
});

const noteOf = (state: readonly MachineMeasure[], machines: readonly MachineMeasure[] = []) => ({
  state: { listed: null, views: [], both: [], machines: state, jobs: [], closed: [] },
  machines,
});

describe("startBook and the procedure dispatcher.starts", () => {
  it("gives the closed and the open starts, with no record of an adopted machine, and keeps the last ones", async () => {
    const book = startBook(3);
    book.note(noteOf([open("rda-1", 1), open("rda-2", 2, { asked: null })]));
    expect(book.starts().map((each) => each.machine)).toEqual(["rda-1"]);
    book.note(noteOf([open("rda-3", 3), open("rda-4", 4)], [open("rda-0", 9), open("rda-1", 1)]));
    expect(book.starts().map((each) => each.machine)).toEqual(["rda-1", "rda-3", "rda-4"]);
    const module: ProcedureModule = { name: "dispatcher", procedures: [startsProcedure(book)] };
    expect(await callerOf(module)([...STARTS_PATH], {})).toEqual(book.starts());
    await expect(callerOf(module)([...STARTS_PATH], { at: 1 })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("doubleStartWatch", () => {
  it("counts the double starts with a peer, tells each one time, and reads again only after the time PEERS_READ_MS", async () => {
    const problems: string[] = [];
    let reads = 0;
    const watch = doubleStartWatch({
      peers: ["http://peer.example/api"],
      own: { starts: () => [open("rda-1", 7)] },
      read: () => {
        reads += 1;
        return Promise.resolve([open("rdb-1", 7)]);
      },
      problem: (text) => problems.push(text),
    });
    expect(watch.last()).toBeNull();
    for (const at of [0, 1_000, PEERS_READ_MS, 2 * PEERS_READ_MS]) {
      watch.note(at);
      await watch.settled();
    }
    expect(reads).toBe(3);
    expect(watch.last()).toMatchObject({ count: 1, unproven: 0, dispatchers: ["rda", "rdb"] });
    expect(problems).toEqual([`The job 7 of the run 100 of ${REPO} has machines of two dispatchers: rda-1, rdb-1.`]);
  });

  it("gives a count with no join and one problem for a peer that fails or gives a wrong answer", async () => {
    for (const read of [() => Promise.reject(new Error("The link is cut.")), () => Promise.resolve([{ format: "other/1" }]), () => Promise.resolve(null)]) {
      const problems: string[] = [];
      const watch = doubleStartWatch({ peers: ["http://peer.example/api"], own: { starts: () => [open("rda-1", 7)] }, read, problem: (text) => problems.push(text) });
      watch.note(0);
      await watch.settled();
      expect(watch.last()).toMatchObject({ count: 0, dispatchers: ["rda"] });
      expect(problems).toEqual([expect.stringMatching(/^The read of the starts of the peer http:\/\/peer\.example\/api failed: /)]);
    }
  });
});

/** This function makes a meter that keeps the callback of each observable gauge. */
const gauges = () => {
  const callbacks = new Map<string, (result: { observe(value: number): void }) => void>();
  const nothing = { add: () => {}, record: () => {} };
  const meter = {
    createCounter: () => nothing,
    createHistogram: () => nothing,
    createObservableGauge: (name: string) => ({ addCallback: (callback: (result: { observe(value: number): void }) => void) => callbacks.set(name, callback) }),
  } as unknown as Meter;
  const read = (name: string): number[] => {
    const values: number[] = [];
    callbacks.get(name)?.({ observe: (value) => values.push(value) });
    return values;
  };
  return { meter, read };
};

describe("two programs that serve one repository", () => {
  /** This function starts a program of one dispatcher on its own fakes, with the same run and job as the other program. */
  const start = async (prefix: string, clockStart: number, peers: readonly string[] | null) => {
    const clock = fakeClock(clockStart);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [{ labels: ["run-100-1"], duration: 4000 }]);
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const lines: LogLine[] = [];
    const meter = gauges();
    const wire = wireOf(pve.api);
    const ports: ProgramPorts = {
      github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
      proxmox: () => wire,
      folders: () => {
        throw new Error("The test has no folders.");
      },
      exists: () => Promise.resolve(false),
      firstList: () => Promise.resolve(null),
    slotGrant: () => Promise.reject(new Error("The test reads no grant.")),
    ...NO_APPS,
      log: (line) => lines.push(line),
      signal: new AbortController().signal,
      meter: meter.meter,
      clock,
      // The two processes started at different times, and the wall clock is the same.
      wall: () => clock.now() - clockStart + 5_000_000,
      process: fakeProcess({ clock }),
      random: () => 0,
      suffix: countingSuffix(),
    };
    const settings = { format: "dispatch-settings/1", prefix, capacity: 2, sizes: ["small"], standard: "small" };
    const read = parseProgram(doc({ settings, status: { port: 0 }, ...(peers === null ? {} : { doubleStarts: { peers } }) }));
    if (!read.ok) throw new Error(read.problems.join(" "));
    const prepared = await prepareProgram(read.value, SECRETS, ports);
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    let ready = false;
    const started = runProgram(prepared.value, ports).finally(() => {
      ready = true;
    });
    for (let step = 0; step < 50 && !ready; step += 1) {
      await clock.advance(0);
      await settle();
    }
    const life = await started;
    const advance = async (time: number): Promise<void> => {
      for (let moved = 0; moved < time; moved += 500) {
        await clock.advance(500);
        pve.tick();
        await settle();
      }
    };
    const url = prepared.value.status?.info.endpoints().find((endpoint) => endpoint.type === "http")?.address ?? "";
    const stop = async (): Promise<void> => {
      const exit = life.shutdown("The test ended.");
      for (let step = 0; step < 200 && life.state !== "exited"; step += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await advance(100);
      }
      await exit;
    };
    return { prepared: prepared.value, lines, meter, advance, url, stop };
  };

  it("shows the double start in the gauge, in the status and in the log of the dispatcher that reads its peer over HTTP", async () => {
    const first = await start("rda", 0, null);
    await first.advance(3_000);
    const second = await start("rdb", 7_000_000, [first.url]);
    await second.advance(3_000);
    await second.prepared.doubleStarts?.settled();
    // The first read can come before the first machine. The next read is one minute later.
    await second.advance(PEERS_READ_MS + 10_000);
    await second.prepared.doubleStarts?.settled();
    expect(second.meter.read(DOUBLE_STARTS_METRIC)).toEqual([1]);
    expect(second.meter.read(DOUBLE_STARTS_DISPATCHERS_METRIC)).toEqual([2]);
    expect(second.prepared.doubleStarts?.last()).toMatchObject({ count: 1, unproven: 0 });
    const answer = (await (await fetch(`${second.url}/${STATUS_PATH.join("/")}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as unknown;
    expect(JSON.stringify(answer)).toContain('"doubleStarts":{"count":1,"dispatchers":["rda","rdb"]}');
    expect(second.lines.filter((line) => line.event === "problem" && line.text.includes("machines of two dispatchers"))).toHaveLength(1);
    expect(first.prepared.doubleStarts).toBeNull();
    expect(first.meter.read(DOUBLE_STARTS_METRIC)).toEqual([]);
    await second.stop();
    await first.stop();
  });
});

describe("the field doubleStarts of a program", () => {
  it("refuses a list with no peer, with too many peers or with a URL that is not of a host", () => {
    for (const peers of [undefined, [], Array.from({ length: 9 }, () => "http://a.example/api"), ["ftp://a.example"], ["http://user@a.example/api"], [7]]) {
      const read = parseProgram(doc({ doubleStarts: { peers } }));
      expect(read.ok ? [] : read.problems, JSON.stringify(peers)).toEqual([expect.stringMatching(/doubleStarts\.peers/)]);
    }
    const read = parseProgram(doc({ doubleStarts: { peers: ["http://192.0.2.7:9465/api/"] } }));
    expect(read.ok && read.value.doubleStarts).toEqual({ peers: ["http://192.0.2.7:9465/api"] });
  });
});

