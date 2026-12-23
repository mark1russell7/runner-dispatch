/**
 * This module has a fake daemon of a host for the tests of the lease. The program does not import this module.
 *
 * The fake gives the memory of the host to its boxes over HTTP, with the rules of the real daemon. A larger limit counts at the order.
 * A smaller limit counts only at a report with the number of the last order. Thus the sum of the counts is not above the memory of the host at any time.
 */
import type { LeaseNumber, LeaseReport } from "@mark1russell7/runner-dispatch";
import { embeddedProcess, localDev, service } from "@mark1russell7/service";
import { createRegistry, defineProcedure, hostPolicy, ms, type AnyProcedure } from "@procedures/client";
import { createProcedureHost, LOCAL_LISTENER_KNOBS } from "@procedures/peer";
import * as z from "zod";
import { LEASE_PATH, type LeaseAnswer } from "./slot-lease.ts";

/** This constant is the memory of one slot of the fake, in MiB. */
export const SLOT_MB = 4096;

/** This constant is the token of each box of the fake. */
export const BOX_TOKEN = "box-token-of-the-tests-0123456789abcdef";

interface Share {
  attach: string | null;
  readonly past: string[];
  number: LeaseNumber | null;
  target: number;
  counted: number;
  answered: boolean;
}

/** This record is a fake host with the controls of a test. The counts are in slots. */
export interface SlotHostFake {
  /** This field is the base URL of the procedures. */
  readonly url: string;
  /** This field is the port of the listener. */
  readonly port: number;
  /** This list has each report that the host got. */
  readonly reports: readonly LeaseReport[];
  /** This function gives a box a new limit. It gives `false` when the memory of the host is not free. */
  limit(box: string, slots: number): boolean;
  /** This function gives the slots that a box can use, by the count of the host. */
  counted(box: string): number;
  /** This function starts the host again with a new store. Its numbers start at 1. */
  restore(store: string): void;
  close(): Promise<void>;
}

const text = z.string().min(1).max(200);
const whole = z.number().int().min(0);
const reportSchema = z.object({
  box: text,
  attach: text,
  kind: z.enum(["attach", "shrinking", "settled"]),
  number: z.object({ epoch: whole, seq: whole, store: text.exactOptional() }).nullable(),
  limitMb: z.number().min(0),
  heldMb: z.number().min(0),
});

const s = (value: number) => ({ value, unit: "s" });

/** This function starts a fake host with the slots of each box, on a free port of the loopback address. */
export async function startSlotHost(memory: number, boxes: Readonly<Record<string, number>>): Promise<SlotHostFake> {
  let store = "store-1";
  let seq = 0;
  const reports: LeaseReport[] = [];
  const shares = new Map<string, Share>(Object.entries(boxes).map(([box, slots]) => [box, { attach: null, past: [], number: null, target: slots * SLOT_MB, counted: slots * SLOT_MB, answered: false }]));
  const shareOf = (box: string): Share => {
    const share = shares.get(box);
    if (share === undefined) throw new Error(`The fake host has no box ${box}.`);
    return share;
  };
  const issue = (share: Share, target: number): void => {
    seq += 1;
    share.number = { epoch: 1, seq, store };
    share.target = target;
    share.counted = Math.max(share.counted, target);
    share.answered = false;
  };
  const take = (report: LeaseReport): LeaseAnswer => {
    reports.push(report);
    const share = shares.get(report.box);
    if (share === undefined) return { verdict: "unknown", order: null };
    const answer = (verdict: LeaseAnswer["verdict"]): LeaseAnswer => ({
      verdict,
      order: share.attach === null || share.number === null || share.answered ? null : { box: report.box, attach: share.attach, number: share.number, limitMb: share.target },
    });
    if (report.attach !== share.attach) {
      if (share.past.includes(report.attach)) return { verdict: "old-life", order: null };
      if (share.attach !== null) share.past.push(share.attach);
      share.attach = report.attach;
      share.counted = Math.max(share.counted, report.limitMb);
      issue(share, share.target);
      return answer("attached");
    }
    if (report.number?.seq !== share.number?.seq || report.number?.store !== share.number?.store) return answer("behind");
    share.answered = true;
    share.counted = Math.max(share.target, Math.min(share.counted, report.limitMb));
    return answer(report.limitMb > share.target ? "shrinking" : "settled");
  };
  const report = defineProcedure({
    path: [...LEASE_PATH],
    input: reportSchema,
    output: z.custom<LeaseAnswer>(() => true),
    metadata: { title: "Report a box", description: "This procedure gets the report of a box and gives the order of the host.", tags: ["test"], effects: { reads: ["slots"], writes: ["slots"], idempotent: true, destructive: false } },
    handler: (input) => take(input),
  }) as AnyProcedure;
  const path = LEASE_PATH.join(".");
  const host = createProcedureHost({
    name: "slot-host",
    registry: createRegistry({ name: "slots", procedures: [report] }),
    policy: hostPolicy({ expose: [path], strictCalls: true, timeout: ms(5_000), token: BOX_TOKEN }),
    faces: { http: { basePath: "/api", expose: [path] } },
    listen: [{ name: "http", host: "127.0.0.1", port: 0, faces: ["http"], knobs: LOCAL_LISTENER_KNOBS }],
    probes: false,
    logger: { log: () => {} },
  });
  const builder = service("slot-host-test").readiness({ type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 }).liveness({ type: "window", failAfter: s(45) }).startup(s(10)).profile(localDev);
  const life = await host.declare(builder).run({ process: embeddedProcess() });
  const url = host.info.endpoints().find((endpoint) => endpoint.type === "http")?.address ?? "";
  return {
    url,
    port: Number(new URL(url).port),
    reports,
    limit(box, slots) {
      const share = shareOf(box);
      const sum = [...shares.values()].reduce((total, each) => total + each.counted, 0);
      if (sum + Math.max(0, slots * SLOT_MB - share.counted) > memory * SLOT_MB) return false;
      issue(share, slots * SLOT_MB);
      return true;
    },
    counted: (box) => shareOf(box).counted / SLOT_MB,
    restore(next) {
      store = next;
      seq = 0;
      for (const share of shares.values()) issue(share, share.target);
    },
    async close() {
      await life.shutdown("The test ended.");
      await life.done;
    },
  };
}
