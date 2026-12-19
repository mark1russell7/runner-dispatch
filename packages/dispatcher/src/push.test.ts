/**
 * The property of the push of the alarms: a random sequence of passes, with alarms that start and stop and a server that
 * fails at random. A stand-in of `fetch` is the server.
 */
import { seedOf } from "@mark1russell7/rigor-generators";
import type { AlarmNote } from "@mark1russell7/runner-dispatch";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAlarmPush, PUSH_RETRY_MS } from "./push.ts";

const SEED = seedOf("runner-dispatch/alarm-push");

afterEach(() => vi.unstubAllGlobals());

/** This record is one pass of the property: the change of the alarm, the answer of the server and the time to the pass. */
const pass = fc.record({
  change: fc.constantFrom("start", "stop", "none"),
  takes: fc.boolean(),
  wait: fc.integer({ min: 1, max: 2 * PUSH_RETRY_MS }),
});

describe("createAlarmPush", () => {
  it("sends the text of each start until a server takes it, at most one time in each wait, and nothing after that", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(pass, { maxLength: 30 }), async (passes) => {
        let takes = true;
        const sent: string[] = [];
        vi.stubGlobal("fetch", (_url: string, init: { body: string }) => {
          sent.push(init.body);
          return Promise.resolve({ ok: takes, status: takes ? 200 : 503 });
        });
        const push = createAlarmPush({ topic: "t", server: "http://ntfy.invalid", prefix: "rd", onFailure: () => {} });
        let on = false;
        let due: { readonly text: string; from: number } | null = null;
        const model: string[] = [];
        let at = 0;
        for (const [index, step] of passes.entries()) {
          at += step.wait;
          takes = step.takes;
          // An alarm only starts when it is off, and it only stops when it is on, as `noteAlarms` does.
          const started: boolean = step.change === "start" && !on;
          const stopped: boolean = step.change === "stop" && on;
          const text = `start ${index}`;
          if (started) due = { text, from: at };
          if (stopped) due = null;
          on = started || (on && !stopped);
          if (due !== null && at >= due.from) {
            model.push(due.text);
            if (takes) due = null;
            else due.from = at + PUSH_RETRY_MS;
          }
          const changes = started || stopped ? [{ kind: "jobs.starved" as const, on: started, at, value: 1, threshold: 1, text }] : [];
          const note: AlarmNote = { state: { unregistered: 0, starvedFrom: null, on: [] }, values: { "machines.unregistered": 0, "jobs.starved": 0 }, changes };
          push.note(note, at);
          await push.settled();
        }
        expect(sent).toEqual(model);
      }),
      { seed: SEED, numRuns: 100 },
    );
  });
});
