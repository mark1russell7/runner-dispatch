import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ALARM_RULES, EMPTY_ALARMS, machineFacts, noteAlarms, type AlarmChange, type AlarmState } from "./alarm.ts";
import type { PassReport } from "./dispatcher.ts";
import type { MachineEvent, MachineState } from "./lifecycle.ts";
import { EMPTY_MEASURES, noteReport } from "./measures.ts";
import type { LifeStep, WaitReason } from "./plan.ts";
import type { MachineRecord } from "./records.ts";

const RUN = { repository: "octo/app", runId: 100, runAttempt: 1 };
const MINUTE = 60_000;

const measureOf = (name: string): MachineRecord => ({ name, size: "small", ...RUN });
const step = (machine: string, from: MachineState, on: MachineEvent, to: MachineState, at = 0): LifeStep => ({ machine, run: RUN, from, on, to, transition: on, at });
const unregistered = (machine = "rd-1"): LifeStep => step(machine, "made", "timer.register", "done");
const lifeOf = (name: string, state: MachineState) => ({ machine: measureOf(name), life: { state, at: 0, tries: 0 } }) as unknown as PassReport["lives"][number];
const wait = (reason: WaitReason): PassReport["waits"][number] => ({ run: RUN, jobs: 1, reason, text: "" });

const reportOf = (over: Partial<PassReport> = {}): PassReport => ({
  at: 0,
  read: over.at ?? 0,
  listed: true,
  viewed: ["octo/app"],
  jobs: [],
  asked: [],
  stopped: false,
  steps: [],
  adopted: [],
  destroys: [],
  removals: [],
  made: [],
  waits: [],
  failures: [],
  lives: [],
  cut: false,
  ...over,
});

/** This function notes each report in sequence. It gives the last memory and each change. */
const noteAll = (reports: readonly PassReport[], from: AlarmState = EMPTY_ALARMS): { state: AlarmState; changes: AlarmChange[] } => {
  let state = from;
  const changes: AlarmChange[] = [];
  for (const report of reports) {
    const note = noteAlarms(state, report);
    state = note.state;
    changes.push(...note.changes);
  }
  return { state, changes };
};

describe("the alarm machines.unregistered", () => {
  it("starts one time at the third end as timer.register, and stops when a runner connects", () => {
    const ends = [1, 2, 3, 4].map((at) => reportOf({ at, steps: [unregistered(`rd-${at}`)] }));
    const { state, changes } = noteAll(ends);
    expect(changes).toMatchObject([{ kind: "machines.unregistered", on: true, at: 3, value: 3, threshold: 3 }]);
    expect(changes[0]?.text).toContain("The last 3 machines ended with no registration");
    const stopped = noteAlarms(state, reportOf({ at: 5, steps: [step("rd-5", "made", "runner.registered", "registered")] }));
    expect(stopped.changes).toMatchObject([{ kind: "machines.unregistered", on: false, at: 5, value: 0 }]);
  });

  it("starts in one pass with three ends, and not with two ends", () => {
    expect(noteAll([reportOf({ steps: [unregistered("a"), unregistered("b"), unregistered("c")] })]).changes).toHaveLength(1);
    expect(noteAll([reportOf({ steps: [unregistered("a"), unregistered("b")] })]).changes).toEqual([]);
  });

  it("starts the count again at a registration between the ends", () => {
    const registered = reportOf({ steps: [step("x", "made", "runner.registered", "registered")] });
    const end = reportOf({ steps: [unregistered()] });
    expect(noteAll([end, end, registered, end, end]).changes).toEqual([]);
  });

  it("keeps the count at an end that tells nothing about the network", () => {
    for (const on of ["job.none", "stop", "provider.failed", "timer.make"] as const) {
      const other = reportOf({ steps: [step("x", "made", on, "done")] });
      const end = reportOf({ steps: [unregistered()] });
      expect(noteAll([end, other, end, other, end]).changes, on).toHaveLength(1);
    }
  });
});

describe("the alarm jobs.starved", () => {
  const starving = (at: number, reason: WaitReason = "backoff"): PassReport => reportOf({ at, waits: [wait(reason)] });

  it("starts after 3,600 seconds with a job that waits and no completed job", () => {
    const { changes, state } = noteAll([starving(0), starving(59 * MINUTE), starving(60 * MINUTE), starving(61 * MINUTE)]);
    expect(changes).toMatchObject([{ kind: "jobs.starved", on: true, at: 60 * MINUTE, value: 3600, threshold: 3600 }]);
    expect(noteAlarms(state, reportOf({ at: 62 * MINUTE })).changes).toMatchObject([{ kind: "jobs.starved", on: false }]);
  });

  it("starts for a provider that gives no list, and a pass that reads nothing does not stop the time", () => {
    const blind = reportOf({ at: 30 * MINUTE, listed: false });
    const noView = reportOf({ at: 40 * MINUTE, failures: [{ request: "view", target: "octo/app", text: "" }] });
    expect(noteAll([starving(0, "provider"), blind, noView, starving(60 * MINUTE, "provider")]).changes).toHaveLength(1);
    expect(noteAll([starving(0), reportOf({ at: 30 * MINUTE }), starving(60 * MINUTE)]).changes).toEqual([]);
  });

  it("starts the time again at a completed job, and has no time while a machine does a job", () => {
    const completed = reportOf({ at: 50 * MINUTE, waits: [wait("capacity")], steps: [step("a", "busy", "job.completed", "done")] });
    expect(noteAll([starving(0), completed, starving(109 * MINUTE)]).changes).toEqual([]);
    expect(noteAll([starving(0), completed, starving(110 * MINUTE)]).changes).toHaveLength(1);
    const working = reportOf({ at: 50 * MINUTE, waits: [wait("capacity")], lives: [lifeOf("a", "busy")] });
    expect(noteAll([starving(0), working, starving(100 * MINUTE)]).changes).toEqual([]);
  });

  it("counts a machine with no job yet as a job that waits, and does not count the waits of a decision", () => {
    const made = (at: number): PassReport => reportOf({ at, lives: [lifeOf("a", "made")] });
    expect(noteAll([made(0), made(60 * MINUTE)]).changes).toHaveLength(1);
    for (const reason of ["trust", "label", "stop", "after"] as const) {
      expect(noteAll([starving(0, reason), starving(600 * MINUTE, reason)]).changes, reason).toEqual([]);
    }
  });
});

describe("noteAlarms", () => {
  it("gives a start and a stop in turn for each alarm, and an alarm is on only at its threshold or above it", async () => {
    const kinds: readonly (readonly [MachineState, MachineEvent, MachineState])[] = [
      ["made", "timer.register", "done"],
      ["made", "runner.registered", "registered"],
      ["busy", "job.completed", "done"],
      ["made", "job.none", "done"],
    ];
    const pass = fc.record({ gap: fc.integer({ min: 1, max: 40 }), steps: fc.array(fc.constantFrom(...kinds), { maxLength: 3 }), waits: fc.boolean() });
    await fc.assert(
      fc.property(fc.array(pass, { maxLength: 40 }), (passes) => {
        let at = 0;
        let state = EMPTY_ALARMS;
        const last = new Map<string, boolean>();
        for (const each of passes) {
          at += each.gap * MINUTE;
          const note = noteAlarms(state, reportOf({ at, steps: each.steps.map((kind) => step("x", ...kind)), waits: each.waits ? [wait("backoff")] : [] }));
          for (const change of note.changes) {
            expect(change.on).toBe(!(last.get(change.kind) ?? false));
            last.set(change.kind, change.on);
          }
          for (const kind of ["machines.unregistered", "jobs.starved"] as const) {
            expect(note.state.on.includes(kind)).toBe(note.values[kind] >= ALARM_RULES[kind]);
            expect(last.get(kind) ?? false).toBe(note.state.on.includes(kind));
          }
          state = note.state;
        }
      }),
      { seed: 20_261_218, numRuns: 200 },
    );
  });
});

describe("machineFacts", () => {
  it("gives each end and each first address in one pass only", () => {
    const made = measureOf("rd-1");
    const reports = [
      reportOf({ at: 0, made: [made], asked: [{ machine: "rd-1", at: 0 }], lives: [lifeOf("rd-1", "asked")] }),
      reportOf({ at: 1, addresses: [{ machine: "rd-1", seconds: null }], lives: [lifeOf("rd-1", "made")] }),
      reportOf({ at: 2, addresses: [{ machine: "rd-1", seconds: 9 }], lives: [lifeOf("rd-1", "made")] }),
      reportOf({ at: 3, addresses: [{ machine: "rd-1", seconds: 9 }], steps: [unregistered("rd-1")], lives: [lifeOf("rd-1", "done")] }),
      reportOf({ at: 4, lives: [lifeOf("rd-1", "done")] }),
      reportOf({ at: 5, steps: [step("rd-1", "done", "provider.destroyed", "destroyed")] }),
    ];
    let state = EMPTY_MEASURES;
    const facts = reports.map((report) => {
      const note = noteReport(state, report);
      const given = machineFacts(state, note);
      state = note.state;
      return given;
    });
    const none = { ends: [], addresses: [], traffic: [] };
    expect(facts).toEqual([
      none,
      none,
      { ends: [], addresses: [{ machine: "rd-1", size: "small", seconds: 9 }], traffic: [] },
      { ends: [{ machine: "rd-1", size: "small", end: "timer.register", addressed: true }], addresses: [], traffic: [] },
      none,
      none,
    ]);
  });

  it("gives the highest memory of a machine one time, when its record is complete", () => {
    const at = (guestMb: number) => [{ machine: "rd-1", guestMb }, { machine: "rd-2", guestMb: 10 }];
    const lives = [lifeOf("rd-1", "made"), lifeOf("rd-2", "made"), lifeOf("rd-3", "made")];
    const reports = [
      reportOf({ made: ["rd-1", "rd-2", "rd-3"].map((name) => measureOf(name)), asked: ["rd-1", "rd-2", "rd-3"].map((machine) => ({ machine, at: 0 })), lives }),
      reportOf({ at: 1, memory: at(900), jobs: [{ ...RUN, jobId: 7, status: "in_progress", runner: "rd-1", name: "e2e" }], lives }),
      reportOf({ at: 2, memory: at(2_500), lives }),
      reportOf({ at: 3, memory: at(700), lives }),
      reportOf({ at: 4, steps: ["rd-1", "rd-2", "rd-3"].map((name) => step(name, "done", "provider.destroyed", "destroyed")) }),
      reportOf({ at: 5 }),
    ];
    let state = EMPTY_MEASURES;
    const peaks = reports.map((report) => {
      const note = noteReport(state, report);
      const given = machineFacts(state, note).peaks;
      state = note.state;
      return given;
    });
    expect(peaks).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      [
        { machine: "rd-1", size: "small", job: "e2e", guestMb: 2_500 },
        { machine: "rd-2", size: "small", job: null, guestMb: 10 },
      ],
      undefined,
    ]);
  });

  it("gives the start of a machine one time, with its spare", () => {
    const registered = (name: string): LifeStep => step(name, "made", "runner.registered", "registered", 9_000);
    const asked = [{ machine: "rd-1", at: 0 }, { machine: "rd-2", at: 0 }];
    const reports = [
      reportOf({ made: [measureOf("rd-1"), measureOf("rd-2")], asked, lives: [lifeOf("rd-1", "made"), lifeOf("rd-2", "made")] }),
      reportOf({ at: 9_000, steps: [registered("rd-1"), registered("rd-2")], spares: { wanted: 1, ready: 0, total: 1, machines: ["rd-1"] }, lives: [lifeOf("rd-1", "registered"), lifeOf("rd-2", "registered")] }),
      reportOf({ at: 18_000, lives: [lifeOf("rd-1", "registered"), lifeOf("rd-2", "registered")] }),
    ];
    let state = EMPTY_MEASURES;
    const starts = reports.map((report) => {
      const note = noteReport(state, report);
      const given = machineFacts(state, note).starts;
      state = note.state;
      return given;
    });
    expect(starts).toEqual([
      undefined,
      [
        { machine: "rd-1", size: "small", spare: true, seconds: 9 },
        { machine: "rd-2", size: "small", spare: false, seconds: 9 },
      ],
      undefined,
    ]);
  });

  it("gives the traffic of a machine one time, in the pass that completes its record", () => {
    const traffic = (received: number, sent: number) => [{ machine: "rd-1", received, sent }];
    const reports = [
      reportOf({ at: 0, made: [measureOf("rd-1")], asked: [{ machine: "rd-1", at: 0 }], lives: [lifeOf("rd-1", "asked")] }),
      reportOf({ at: 1, traffic: traffic(500, 20), lives: [lifeOf("rd-1", "made")] }),
      reportOf({ at: 2, traffic: traffic(9_000, 30), lives: [lifeOf("rd-1", "busy")] }),
      // An old read has smaller counts. The record keeps the largest counts.
      reportOf({ at: 3, traffic: traffic(700, 25), steps: [step("rd-1", "busy", "job.completed", "done")], lives: [lifeOf("rd-1", "done")] }),
      reportOf({ at: 4, steps: [step("rd-1", "done", "provider.destroyed", "destroyed")] }),
      reportOf({ at: 5 }),
    ];
    let state = EMPTY_MEASURES;
    const facts = reports.map((report) => {
      const note = noteReport(state, report);
      const given = machineFacts(state, note).traffic;
      state = note.state;
      return given;
    });
    expect(facts).toEqual([[], [], [], [], [{ machine: "rd-1", size: "small", received: 9_000, sent: 30 }], []]);
  });

  it("tells a machine with no address, and a machine with no read", () => {
    const end = (over: Partial<PassReport>) => {
      const note = noteReport(EMPTY_MEASURES, reportOf({ steps: [unregistered("rd-1")], lives: [lifeOf("rd-1", "done")], ...over }));
      return machineFacts(EMPTY_MEASURES, note).ends.map((each) => each.addressed);
    };
    expect(end({ addresses: [{ machine: "rd-1", seconds: null }] })).toEqual([false]);
    expect(end({})).toEqual([null]);
  });
});
