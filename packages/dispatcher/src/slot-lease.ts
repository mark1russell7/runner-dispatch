/**
 * The live lease of the slots over HTTP: the dispatcher reports to the daemon of its host, and it gets the orders of the daemon.
 *
 * The rules of the lease are in the library (`slot-lease.ts`). This module has the state file, the calls and the telemetry.
 * At each pass, the dispatcher sends one report. The answer can have an order. The dispatcher applies it, writes its state and reports again at once.
 *
 * The state goes to the file before the report of an order. Thus a dispatcher that starts again does not have more slots than its host counts.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import {
  applyLeaseOrder,
  LEASE_PAST_STORES_MAX,
  openSlotLease,
  settleSlotLease,
  slotLeaseGrant,
  slotLeaseReport,
  type LeaseOrder,
  type LeaseReport,
  type SlotGrant,
  type SlotLease,
} from "@mark1russell7/runner-dispatch";
import { logs, metrics, SeverityNumber } from "@opentelemetry/api";
import { Client, HttpTransport, ms, pathToMethod, tracingInterceptor } from "@procedures/client";
import { writeFileAtomic } from "@procedures/fs/files";
import * as z from "zod";
import { METER_NAME, type DispatchMeter } from "./telemetry.ts";

/** This constant is the path of the procedure of the host that gets the report of a box. */
export const LEASE_PATH: readonly ["resources", "boxReport"] = Object.freeze(["resources", "boxReport"] as const);

/** This constant is the longest time of all the reports of one pass, in milliseconds. */
export const LEASE_TIMEOUT_MS = 5_000;

/** This constant is the most reports of one pass. An order needs two, and an order that comes during the pass needs one more. */
export const LEASE_REPORTS_MAX = 4;

/** This constant is the format id of the state file of a lease. */
export const LEASE_FORMAT = "slot-lease/1";

const name = z.string().min(1).max(200);
const whole = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const amount = z.number().min(0).max(1e9);
const number = z.object({ epoch: whole, seq: whole, store: name.exactOptional() });

const VERDICTS = ["attached", "settled", "shrinking", "behind", "ahead", "old-life", "stopped", "unknown"] as const;

/** This record is the answer of the host to a report: its verdict, and the order that the dispatcher must apply, or `null`. */
export interface LeaseAnswer {
  readonly verdict: (typeof VERDICTS)[number];
  readonly order: LeaseOrder | null;
}

/** The host can add a field to its answer. Thus the schema does not refuse a field that it does not know. */
const answerSchema: z.ZodType<LeaseAnswer> = z.object({ verdict: z.enum(VERDICTS), order: z.object({ box: name, attach: name, number, limitMb: amount }).nullable() });

const stateSchema = z.strictObject({
  format: z.literal(LEASE_FORMAT),
  box: name,
  attach: name,
  number: number.nullable(),
  pastStores: z.array(name).max(LEASE_PAST_STORES_MAX),
  targetMb: amount,
  limitMb: amount,
  orders: whole,
});

/** This list has the verdicts of a host that does not take the reports, each with its text. A second try does not change such a verdict. */
const REFUSALS: Partial<Record<LeaseAnswer["verdict"], string>> = {
  unknown: "The host has no share for this box.",
  stopped: "The host has this box as stopped.",
  "old-life": "The host heard a later life of this box. A different dispatcher can have the same name of a box.",
};

/** This constant has the names of the metrics of the lease. */
export const LEASE_METRICS: Readonly<Record<"reports" | "duration" | "memory", string>> = Object.freeze({
  reports: "runner_dispatch.slot.lease.reports",
  duration: "runner_dispatch.slot.lease.duration",
  memory: "runner_dispatch.slot.lease.memory",
});

/** This constant is the name of the attribute of the verdict of the host. A report with no answer has the verdict `silent`. */
export const LEASE_VERDICT_ATTRIBUTE = "runner_dispatch.slot.lease.verdict";

/** This constant is the name of the attribute of the kind of memory: `target`, `limit` or `held`. */
export const LEASE_VALUE_ATTRIBUTE = "runner_dispatch.slot.lease.value";

/** This constant is the event name of the log record of a new life, of an order and of a refusal of the host. */
export const LEASE_EVENT_NAME = "runner_dispatch.slot.lease";

/** This record tells where the host of a lease is, and what one slot is. */
export interface LeaseSettings {
  /** This field is the base URL of the daemon of the host. */
  readonly url: string;
  /** This field is the name of the dispatcher at the host. */
  readonly box: string;
  /** This field is the memory of one slot, in MiB. It is not less than the memory of the largest machine. */
  readonly slotMb: number;
  /** This field is the absolute path of the state file. */
  readonly state: string;
}

/** This type sends one report to a host. */
export type LeaseCall = (settings: LeaseSettings, token: string, report: LeaseReport, signal: AbortSignal, timeout: number) => Promise<unknown>;

/** These are the ports of a lease: the token, the call, the files and the parts of a test. */
export interface LeasePorts {
  /** This field is the token of the box at its host. It is a secret. */
  readonly token: string;
  /** This field is the longest time of all the reports of one pass, in milliseconds. */
  readonly timeout: number;
  /** This function sends one report. The default is an HTTP call. */
  readonly call?: LeaseCall | undefined;
  /** This meter is for a test. The default is the meter of the one OpenTelemetry context of the process. */
  readonly meter?: DispatchMeter | undefined;
  /** This function gives the name of a new life. The default is a random UUID. */
  readonly attach?: (() => string) | undefined;
}

/** This list has the private addresses: the loopback, the private networks and the shared range 100.64.0.0/10. */
const privateAddresses = new BlockList();
privateAddresses.addSubnet("127.0.0.0", 8, "ipv4");
privateAddresses.addSubnet("10.0.0.0", 8, "ipv4");
privateAddresses.addSubnet("172.16.0.0", 12, "ipv4");
privateAddresses.addSubnet("192.168.0.0", 16, "ipv4");
privateAddresses.addSubnet("100.64.0.0", 10, "ipv4");
privateAddresses.addAddress("::1", "ipv6");
privateAddresses.addSubnet("fc00::", 7, "ipv6");

/**
 * This function tells if a URL can get the token of a box: an https URL, or an http URL with a private address.
 * A host name with http can lead to a public address, and the token then goes over an open link.
 *
 * @param value - The text of the URL
 * @returns `true` when the token can go there
 */
export function isLeaseUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(value) || !URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  if (protocol === "https:") return true;
  const address = hostname.replace(/^\[|\]$/g, "");
  return (isIPv4(address) && privateAddresses.check(address, "ipv4")) || (isIPv6(address) && privateAddresses.check(address, "ipv6"));
}

/** This function sends one report over HTTP with the token of the box, in one span for the call. */
export const sendLeaseReport: LeaseCall = ({ url }, token, report, signal, timeout) => {
  const client = new Client({ transport: new HttpTransport({ baseUrl: url, timeout: ms(timeout), defaultHeaders: { Authorization: `Bearer ${token}` } }) });
  return client.call<LeaseReport, unknown>(pathToMethod([...LEASE_PATH]), report, { signal, interceptors: [tracingInterceptor({ onSpan: () => {} })] });
};

/** This error tells that a host answered and did not take the report. */
export class LeaseRefusal extends Error {
  override readonly name = "LeaseRefusal";
}

/**
 * This function reads the state of a lease from the text of its file. A text that is not such a state gives `null`.
 * The dispatcher then starts a new life, and its host counts the full memory until the first report.
 *
 * @param text - The text of the file
 * @param box - The name of the box of the settings. A state of a different box is not a state of this lease.
 * @returns The lease, or `null`
 */
export function readLease(text: string, box: string): SlotLease | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const read = stateSchema.safeParse(value);
  if (!read.success || read.data.box !== box) return null;
  const { format: _format, ...lease } = read.data;
  return lease;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/**
 * This function makes the reader of the slots of a dispatcher from a live lease. Each call sends the report of one pass.
 *
 * - The reader gives the slots of the last limit that applied. It throws when the host gives no answer or refuses the report.
 *   The dispatcher then keeps its slots.
 * - After a start in a silence, the first call gives the slots of the state file. The next call tells the silence.
 * - Without the count of the machines, the reader sends no report: a count that is too small gives a slot back too early.
 *
 * @param settings - The host, the box, the memory of a slot and the state file
 * @param ports - The token, the time limit and the parts of a test
 * @returns The reader for the option `slots` of a dispatcher
 */
export function slotLease(settings: LeaseSettings, ports: LeasePorts): (signal: AbortSignal, used: number | null) => Promise<SlotGrant> {
  const { box, slotMb, state: file } = settings;
  const send = ports.call ?? sendLeaseReport;
  const attach = ports.attach ?? randomUUID;
  let lease: SlotLease | null = null;
  let loaded = false;
  /** This value is the count of the orders in the slots that the dispatcher has. It is `null` before the first slots. */
  let given: number | null = null;
  let refused: string | null = null;
  let instruments: { readonly report: (verdict: string, seconds: number) => void; readonly held: (heldMb: number) => void } | null = null;

  const instrument = (): NonNullable<typeof instruments> => {
    const meter = ports.meter ?? metrics.getMeter(METER_NAME);
    const reports = meter.createCounter(LEASE_METRICS.reports, { description: "The count of the reports to the host of the slots, by the verdict of the host.", unit: "{report}" });
    const duration = meter.createHistogram(LEASE_METRICS.duration, { description: "The time of a report to the host of the slots.", unit: "s" });
    let held = 0;
    meter.createObservableGauge(LEASE_METRICS.memory, { description: "The memory of the lease: the target of the last order, the limit at this time, and the memory of the machines.", unit: "By" }).addCallback((result) => {
      if (lease === null) return;
      for (const [value, mb] of [["target", lease.targetMb], ["limit", lease.limitMb], ["held", held]] as const) result.observe(mb * 2 ** 20, { [LEASE_VALUE_ATTRIBUTE]: value });
    });
    return {
      report: (verdict, seconds) => {
        reports.add(1, { [LEASE_VERDICT_ATTRIBUTE]: verdict });
        duration.record(seconds, { [LEASE_VERDICT_ATTRIBUTE]: verdict });
      },
      held: (heldMb) => {
        held = heldMb;
      },
    };
  };

  /** This function writes one event with the numbers of the lease, in the trace of the pass. */
  const tell = (body: string, warn: boolean, attributes: Readonly<Record<string, string | number>> = {}): void => {
    logs.getLogger(METER_NAME).emit({
      eventName: LEASE_EVENT_NAME,
      severityNumber: warn ? SeverityNumber.WARN : SeverityNumber.INFO,
      severityText: warn ? "WARN" : "INFO",
      body,
      attributes: { "runner_dispatch.slot.lease.box": box, ...attributes },
    });
  };

  /** This function writes the state, and only then the lease changes. A write that fails leaves the lease as it was. */
  const keep = async (next: SlotLease): Promise<void> => {
    if (next === lease) return;
    await writeFileAtomic(file, `${JSON.stringify({ format: LEASE_FORMAT, ...next })}\n`, { mode: 0o600 });
    lease = next;
  };

  const load = async (): Promise<void> => {
    if (loaded) return;
    try {
      lease = readLease(await readFile(file, "utf8"), box);
      if (lease === null) tell(`The file ${file} has no lease of this box. The dispatcher starts a new life of its lease.`, true);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    loaded = true;
  };

  const exchange = async (heldMb: number, signal: AbortSignal): Promise<void> => {
    const end = AbortSignal.any([signal, AbortSignal.timeout(ports.timeout)]);
    instruments ??= instrument();
    instruments.held(heldMb);
    if (lease === null) {
      await keep(openSlotLease(box, attach(), heldMb));
      tell(`The dispatcher starts a lease of the slots with ${String(heldMb)} MiB in use.`, false);
    }
    for (let sent = 0; sent < LEASE_REPORTS_MAX; sent++) {
      const current = settleSlotLease(lease as unknown as SlotLease, heldMb);
      await keep(current);
      const from = performance.now();
      let verdict = "silent";
      let answer: LeaseAnswer;
      try {
        answer = answerSchema.parse(await send(settings, ports.token, slotLeaseReport(current, heldMb), end, ports.timeout));
        ({ verdict } = answer);
      } finally {
        instruments.report(verdict, (performance.now() - from) / 1000);
      }
      const refusal = REFUSALS[answer.verdict];
      if (refusal !== undefined) throw new LeaseRefusal(refusal);
      if (answer.order === null) return;
      const next = applyLeaseOrder(current, answer.order, heldMb);
      // The host sends the last order again until it gets the number. An order that changes nothing thus ends the pass.
      if (next === current) return;
      await keep(next);
      tell(`The host gives a limit of ${String(next.targetMb)} MiB.`, false, {
        "runner_dispatch.slot.epoch": answer.order.number.epoch,
        "runner_dispatch.slot.seq": answer.order.number.seq,
        "runner_dispatch.slot.count": slotLeaseGrant(next, slotMb).slots,
      });
    }
  };

  const grant = (from: SlotLease): SlotGrant => {
    given = from.orders;
    return slotLeaseGrant(from, slotMb);
  };

  /**
   * This function gives the slots of the lease after an error. It throws the error when the dispatcher has these slots already.
   * An order can apply before the error. The host can have the report of it when only the answer is lost, and it then uses the slot again.
   */
  const slots = (error: unknown): SlotGrant => {
    if (lease === null || given === lease.orders) throw error;
    return grant(lease);
  };

  return async (signal, used) => {
    await load();
    if (used === null) return slots(new Error("The dispatcher does not know the count of its machines yet, thus it sent no report to the host of the slots."));
    try {
      await exchange(used * slotMb, signal);
    } catch (error) {
      if (error instanceof LeaseRefusal && refused !== error.message) tell(error.message, true);
      refused = error instanceof LeaseRefusal ? error.message : refused;
      return slots(error);
    }
    refused = null;
    return grant(lease as unknown as SlotLease);
  };
}
