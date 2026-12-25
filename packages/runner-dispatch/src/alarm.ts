import type { PassReport } from "./dispatcher.ts";
import type { MachineEvent } from "./lifecycle.ts";
import type { MeasureNote, MeasureState } from "./measures.ts";
import type { WaitReason } from "./plan.ts";
import type { Traffic } from "./ports.ts";

/**
 * This type names an alarm of the dispatcher:
 *
 * - `machines.unregistered`: the runner of each of the last machines did not connect in the time `register`.
 *   A machine with no address, for example from an empty pool of a DHCP server, gives this alarm.
 * - `jobs.starved`: jobs wait, no job completes and no machine does a job.
 */
export type AlarmKind = "machines.unregistered" | "jobs.starved";

/** This list has each alarm of the dispatcher. */
export const ALARM_KINDS: readonly AlarmKind[] = Object.freeze(["machines.unregistered", "jobs.starved"]);

/** This type has the threshold of each alarm. The alarm is on while its value is the threshold or more. */
export type AlarmRules = Readonly<Record<AlarmKind, number>>;

/** This constant has the default thresholds: 3 machines in a row with no registration, and 3,600 seconds with no completed job. */
export const ALARM_RULES: AlarmRules = Object.freeze({ "machines.unregistered": 3, "jobs.starved": 3600 });

/** This record is the memory of the alarms. */
export interface AlarmState {
  /** This field is the count of the machines that ended as `timer.register`, after the last registration of a runner. */
  readonly unregistered: number;
  /** This field is the time from which jobs wait with no completed job, in milliseconds. It is `null` when no job waits so. */
  readonly starvedFrom: number | null;
  /** This list has each alarm that is on. */
  readonly on: readonly AlarmKind[];
}

/** This constant is the memory of the alarms before the first pass. */
export const EMPTY_ALARMS: AlarmState = Object.freeze({ unregistered: 0, starvedFrom: null, on: Object.freeze([]) });

/** This record tells that an alarm started or stopped. */
export interface AlarmChange {
  /** This field names the alarm. */
  readonly kind: AlarmKind;
  /** This field is `true` when the alarm started, and `false` when it stopped. */
  readonly on: boolean;
  /** This field is the time of the pass, in milliseconds. */
  readonly at: number;
  /** This field is the value of the alarm: a count of machines, or a time in seconds. */
  readonly value: number;
  /** This field is the threshold of the alarm. */
  readonly threshold: number;
  /** This field tells the change in a sentence, for a person. */
  readonly text: string;
}

/** This record is the result of one pass for the alarms. */
export interface AlarmNote {
  /** This field is the new memory. */
  readonly state: AlarmState;
  /** This field has the value of each alarm after the pass. */
  readonly values: Readonly<Record<AlarmKind, number>>;
  /** This list has each alarm that the pass started or stopped. An alarm that stays on is not in the list. */
  readonly changes: readonly AlarmChange[];
}

/**
 * This list has the reasons of the waits that a working dispatcher ends.
 * The other reasons are a decision: the trust rules, the labels, the stop switch, a peer or a closed pull request.
 */
const DEMAND: readonly WaitReason[] = ["provider", "backoff", "capacity", "slots", "arbiter"];

const TEXT: Readonly<Record<AlarmKind, (value: number, threshold: number) => string>> = {
  "machines.unregistered": (value) =>
    `The last ${value} machines ended with no registration of their runner. Examine the addresses of the machines, the DHCP server and the network.`,
  "jobs.starved": (value) => `Jobs wait, and no job completed in the last ${value} seconds. Examine the provider and the log of the dispatcher.`,
};

/**
 * This function adds one pass report to the memory of the alarms. It is a function with no effect.
 *
 * - A machine that ends as `timer.register` adds 1 to the count in a row. A runner that connects or a job that completes sets the count to 0.
 *   Each other end does not change the count, because it tells nothing about the network.
 * - The time with no completed job starts at the first pass with a job that waits. A completed job starts it again.
 *   A machine that does a job stops it, thus a long job gives no alarm.
 * - A pass that could not read the provider or a view does not stop the time.
 *
 * @param state - The memory of the alarms
 * @param report - The report of the next pass, in the sequence of the passes
 * @param rules - The threshold of each alarm
 * @returns The new memory, the values and the changes
 */
export function noteAlarms(state: AlarmState, report: PassReport, rules: AlarmRules = ALARM_RULES): AlarmNote {
  let { unregistered } = state;
  let completed = false;
  for (const step of report.steps) {
    if (step.on === "timer.register") unregistered += 1;
    else if (step.to === "registered" || step.to === "busy" || step.on === "job.completed") unregistered = 0;
    if (step.on === "job.completed") completed = true;
  }

  const waits =
    report.waits.some((wait) => DEMAND.includes(wait.reason)) ||
    report.lives.some(({ life }) => life.state === "asked" || life.state === "made" || life.state === "registered");
  const working = report.lives.some(({ life }) => life.state === "busy");
  const blind = !report.listed || report.failures.some((failure) => failure.request === "view");
  let { starvedFrom } = state;
  if (working) starvedFrom = null;
  else if (waits) starvedFrom = completed ? report.at : (starvedFrom ?? report.at);
  else if (completed || !blind) starvedFrom = null;

  const values: Readonly<Record<AlarmKind, number>> = {
    "machines.unregistered": unregistered,
    "jobs.starved": starvedFrom === null ? 0 : Math.max(0, Math.floor((report.at - starvedFrom) / 1000)),
  };
  const on = ALARM_KINDS.filter((kind) => values[kind] >= rules[kind]);
  const changes = ALARM_KINDS.filter((kind) => on.includes(kind) !== state.on.includes(kind)).map((kind): AlarmChange => {
    const started = on.includes(kind);
    const value = values[kind];
    const threshold = rules[kind];
    return { kind, on: started, at: report.at, value, threshold, text: started ? TEXT[kind](value, threshold) : `The alarm ${kind} stopped.` };
  });
  return { state: { unregistered, starvedFrom, on }, values, changes };
}

/** This record is the end of the work of one machine. */
export interface MachineEnd {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the size class of the machine. It is `null` when the records do not have it. */
  readonly size: string | null;
  /** This field is the kind of the end, for example `job.completed`, `timer.register` or `provider.failed`. */
  readonly end: MachineEvent;
  /** This field tells if the machine had an IPv4 address. It is `null` when the provider did not read the addresses. */
  readonly addressed: boolean | null;
}

/** This record is the first address of one machine. */
export interface MachineFirstAddress {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the size class of the machine. It is `null` when the records do not have it. */
  readonly size: string | null;
  /** This field is the time from the start of the machine to the address, in seconds. */
  readonly seconds: number;
}

/** This record is the start of one machine: from its request to the connection of its runner. */
export interface MachineStart {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the size class of the machine. It is `null` when the records do not have it. */
  readonly size: string | null;
  /** This field is `true` when the provider made the machine from a spare. */
  readonly spare: boolean;
  /** This field is the longest time of the start, in seconds: to the end of the first read that showed the runner. */
  readonly seconds: number;
}

/** This record is the highest memory that one machine used. */
export interface MachinePeak {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the size of the machine. It is `null` when the records do not know the size. */
  readonly size: string | null;
  /** This field is the name of the job of the machine in its workflow. It is `null` when no view gave the name. */
  readonly job: string | null;
  /** This field is the highest memory in use in the guest, in MiB. */
  readonly guestMb: number;
}

/** This record is the highest memory that one machine used on its host. */
export interface MachineHostPeak extends Omit<MachinePeak, "guestMb"> {
  /** This field is the highest memory of the machine on its host, in MiB. */
  readonly hostMb: number;
}

/** This record is the network traffic of one machine whose record is complete. */
export interface MachineTotalTraffic extends Traffic {
  /** This field is the name of the machine. */
  readonly machine: string;
  /** This field is the size class of the machine. It is `null` when the records do not have it. */
  readonly size: string | null;
}

/** This record has the facts of one pass for the metrics of the machines. */
export interface MachineFacts {
  /** This list has the end of each machine that ended its work in the pass. */
  readonly ends: readonly MachineEnd[];
  /** This list has the first address of each machine that the pass showed with an address first. */
  readonly addresses: readonly MachineFirstAddress[];
  /** This optional list has the start of each machine whose runner connected in the pass. It is there only when a runner connected. */
  readonly starts?: readonly MachineStart[];
  /** This optional list has the peak memory of each machine whose record became complete in the pass. It is there only when a record has a peak. */
  readonly peaks?: readonly MachinePeak[];
  /** This optional list has the peak memory on the host of each machine whose record became complete in the pass. It is there only when a record has such a peak. */
  readonly hostPeaks?: readonly MachineHostPeak[];
  /** This list has the network traffic of each machine whose record the pass completed. A machine with no read of its traffic is not in it. */
  readonly traffic: readonly MachineTotalTraffic[];
}

/**
 * This function gives the ends, the first addresses, the starts, the memory peaks and the traffic that one pass added to the measures.
 * Each fact is in only one pass.
 *
 * @param before - The memory of the measures before the pass
 * @param note - The result of `noteReport` for the pass
 * @returns The facts
 */
export function machineFacts(before: MeasureState, note: MeasureNote): MachineFacts {
  const ends: MachineEnd[] = [];
  const addresses: MachineFirstAddress[] = [];
  const starts: MachineStart[] = [];
  for (const record of [...note.state.machines, ...note.machines]) {
    const { machine, size, end, address } = record;
    const old = before.machines.find((each) => each.machine === machine);
    if (end !== null && (old === undefined || old.end === null)) {
      ends.push({ machine, size, end, addressed: address === undefined ? null : address !== null });
    }
    if (typeof address === "number" && typeof old?.address !== "number") addresses.push({ machine, size, seconds: address });
    const { asked, registered } = record;
    if (asked !== null && registered !== null && (old === undefined || old.registered === null)) {
      starts.push({ machine, size, spare: record.spare === true, seconds: Math.max(0, registered.at - asked) / 1000 });
    }
  }
  // The peak of a machine that is there can increase. Thus only a complete record gives it.
  const peaks = note.machines.flatMap(({ machine, size, job, guestPeakMb }): MachinePeak[] =>
    guestPeakMb === undefined ? [] : [{ machine, size, job: job ?? null, guestMb: guestPeakMb }],
  );
  const hostPeaks = note.machines.flatMap(({ machine, size, job, hostPeakMb }): MachineHostPeak[] => (hostPeakMb === undefined ? [] : [{ machine, size, job: job ?? null, hostMb: hostPeakMb }]));
  const traffic = note.machines.flatMap(({ machine, size, traffic: counts }): MachineTotalTraffic[] => (counts === undefined ? [] : [{ machine, size, ...counts }]));
  return { ends, addresses, traffic, ...(starts.length === 0 ? {} : { starts }), ...(peaks.length === 0 ? {} : { peaks }), ...(hostPeaks.length === 0 ? {} : { hostPeaks }) };
}
