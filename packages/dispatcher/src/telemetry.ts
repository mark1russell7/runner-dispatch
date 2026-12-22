/**
 * The metrics of the machines and of the alarms of a dispatcher, through the OpenTelemetry API.
 *
 * The metrics go to the one OpenTelemetry context of the process. Without such a context, the meter of the API does nothing.
 * The gauges have the value of each alarm, thus a saved query of a metric store can give the same alarm with `ALARM_QUERIES`.
 */
import { ALARM_RULES, type AlarmChange, type AlarmKind, type AlarmNote, type ClaimAsk, type DoubleStarts, type MachineFacts, type SlotReport, type SpareReport } from "@mark1russell7/runner-dispatch";
import { logs, metrics, SeverityNumber, type Meter } from "@opentelemetry/api";

/** This constant is the name of the meter and of the logger of the dispatcher. */
export const METER_NAME = "runner-dispatch";

/** This constant is the name of the counter of the ends of the machines. */
export const MACHINE_ENDS_METRIC = "runner_dispatch.machine.ends";

/** This constant is the name of the histogram of the time from the start of a machine to its first IPv4 address. */
export const MACHINE_ADDRESS_METRIC = "runner_dispatch.machine.address.duration";

/** This constant is the name of the histogram of the time from the request for a machine to the connection of its runner. */
export const MACHINE_START_METRIC = "runner_dispatch.machine.start.duration";

/** This constant is the name of the histogram of the highest memory in use in the guest of a machine. */
export const MACHINE_MEMORY_METRIC = "runner_dispatch.machine.memory.peak";

/** This constant is the attribute of the name of a job, from the OpenTelemetry semantic conventions. */
export const JOB_NAME_ATTRIBUTE = "cicd.pipeline.task.name";

/** This constant is the name of the attribute that is `true` for a machine from a spare. The count of the histogram then gives the part of the starts with a spare. */
export const MACHINE_SPARE_ATTRIBUTE = "runner_dispatch.machine.spare";

/** This constant has the name of the gauge of the value of each alarm. */
export const ALARM_METRICS: Readonly<Record<AlarmKind, string>> = Object.freeze({
  "machines.unregistered": "runner_dispatch.machine.unregistered",
  "jobs.starved": "runner_dispatch.job.starved",
});

/** This constant has the names of the attributes of the metrics. No attribute has the name of a machine or the id of a run. */
export const ATTRIBUTES: Readonly<Record<"end" | "size" | "address", string>> = Object.freeze({
  end: "runner_dispatch.machine.end",
  size: "runner_dispatch.machine.size",
  address: "runner_dispatch.machine.address",
});

/** This constant is the event name of the log record of an alarm. A query of the sink reads the alarms with this name. */
export const ALARM_EVENT_NAME = "runner_dispatch.alarm";

/**
 * This function writes the event of an alarm that started or stopped, through the one OpenTelemetry context of the process.
 * The event is a log record with an event name. Without a logger provider, the function does nothing.
 *
 * @param change - The alarm that started or stopped
 * @param prefix - The prefix of the dispatcher, which tells two dispatchers apart
 */
export function emitAlarmEvent(change: AlarmChange, prefix: string): void {
  logs.getLogger(METER_NAME).emit({
    eventName: ALARM_EVENT_NAME,
    severityNumber: change.on ? SeverityNumber.WARN : SeverityNumber.INFO,
    severityText: change.on ? "WARN" : "INFO",
    body: change.text,
    attributes: {
      "runner_dispatch.prefix": prefix,
      "runner_dispatch.alarm.kind": change.kind,
      "runner_dispatch.alarm.on": change.on,
      "runner_dispatch.alarm.value": change.value,
      "runner_dispatch.alarm.threshold": change.threshold,
    },
  });
}

/** This record is a saved query with a threshold: it gives a value only while its alarm is on. */
export interface AlarmQuery {
  /** This field is the alarm of the query. */
  readonly kind: AlarmKind;
  /** This field is the query in PromQL. */
  readonly query: string;
}

const queryOf = (kind: AlarmKind): AlarmQuery =>
  Object.freeze({ kind, query: `max(${ALARM_METRICS[kind].replaceAll(".", "_")}) >= ${String(ALARM_RULES[kind])}` });

/** This list has the saved query of each alarm, for a metric store that reads PromQL. */
export const ALARM_QUERIES: readonly AlarmQuery[] = Object.freeze([queryOf("machines.unregistered"), queryOf("jobs.starved")]);

/** This type has the value of each alarm: a count of machines, or a time in seconds. */
export type AlarmValues = AlarmNote["values"];

/** This constant has the value of each alarm before the first pass. */
export const NO_ALARMS: AlarmValues = Object.freeze({ "machines.unregistered": 0, "jobs.starved": 0 });

/** This type is the part of a meter that the dispatcher uses. The meter of `@opentelemetry/api` has this shape. */
export type DispatchMeter = Pick<Meter, "createCounter" | "createHistogram" | "createObservableGauge">;

/** This type is the recorder of the metrics. */
export interface DispatchMetrics {
  /** This method records the facts and the values of the alarms of one pass. */
  record(facts: MachineFacts, alarms: AlarmNote): void;
}

/**
 * This function makes the metrics of a dispatcher on a meter.
 *
 * @param meter - The meter. The default is the meter of the one OpenTelemetry context of the process.
 * @returns The recorder of the metrics
 */
export function dispatchMetrics(meter: DispatchMeter = metrics.getMeter(METER_NAME)): DispatchMetrics {
  const ends = meter.createCounter(MACHINE_ENDS_METRIC, { description: "The count of the machines that ended their work, by the kind of the end.", unit: "{machine}" });
  const address = meter.createHistogram(MACHINE_ADDRESS_METRIC, {
    description: "The time from the start of a machine to its first IPv4 address.",
    unit: "s",
    advice: { explicitBucketBoundaries: [5, 10, 20, 30, 45, 60, 90, 120, 180, 300, 600] },
  });
  const start = meter.createHistogram(MACHINE_START_METRIC, {
    description: "The time from the request for a machine to the first read that shows its runner.",
    unit: "s",
    advice: { explicitBucketBoundaries: [5, 10, 20, 30, 45, 60, 90, 120, 180, 300, 600] },
  });
  const memory = meter.createHistogram(MACHINE_MEMORY_METRIC, {
    description: "The highest memory in use in the guest of a machine, from one read in each pass.",
    unit: "By",
    advice: { explicitBucketBoundaries: [0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 64].map((gib) => gib * 2 ** 30) },
  });
  let values: AlarmValues = NO_ALARMS;
  meter
    .createObservableGauge(ALARM_METRICS["machines.unregistered"], {
      description: "The count of the machines in a row that ended with no registration of their runner.",
      unit: "{machine}",
    })
    .addCallback((result) => result.observe(values["machines.unregistered"]));
  meter
    .createObservableGauge(ALARM_METRICS["jobs.starved"], { description: "The time with jobs that wait and with no completed job.", unit: "s" })
    .addCallback((result) => result.observe(values["jobs.starved"]));
  const sized = (size: string | null) => (size === null ? {} : { [ATTRIBUTES.size]: size });
  return {
    record(facts, alarms) {
      values = alarms.values;
      for (const each of facts.ends) {
        ends.add(1, { [ATTRIBUTES.end]: each.end, ...sized(each.size), [ATTRIBUTES.address]: each.addressed === null ? "unknown" : each.addressed ? "present" : "absent" });
      }
      for (const each of facts.addresses) address.record(each.seconds, sized(each.size));
      for (const each of facts.starts ?? []) start.record(each.seconds, { [MACHINE_SPARE_ATTRIBUTE]: each.spare, ...sized(each.size) });
      for (const each of facts.peaks ?? []) memory.record(each.guestMb * 2 ** 20, { ...sized(each.size), ...(each.job === null ? {} : { [JOB_NAME_ATTRIBUTE]: each.job }) });
    },
  };
}

/** This constant has the names of the metrics of the slots: the two gauges and the counter of the reads. */
export const SLOT_METRICS: Readonly<Record<"granted" | "used" | "reads", string>> = Object.freeze({
  granted: "runner_dispatch.slot.granted",
  used: "runner_dispatch.slot.used",
  reads: "runner_dispatch.slot.reads",
});

/** This constant is the name of the attribute of the kind of a read of the grant. */
export const SLOT_READ_ATTRIBUTE = "runner_dispatch.slot.read";

/** This constant is the event name of the log record of a new grant, a refused grant, or the start of a silence. */
export const SLOT_EVENT_NAME = "runner_dispatch.slot";

/** This type records the slots of each pass. */
export interface SlotMetrics {
  /** This method records what one pass did with the grant. */
  record(slots: SlotReport): void;
}

/**
 * This function makes the metrics and the events of the slots.
 * The gauges have the count of the granted slots and of the machines. The counter has the reads by kind.
 * The event is a log record. The function writes it for each new grant, and at the first pass of a silence or of a refusal.
 *
 * @param prefix - The prefix of the dispatcher
 * @param meter - The meter. The default is the meter of the one OpenTelemetry context of the process.
 * @returns The recorder of the slots
 */
export function slotMetrics(prefix: string, meter: DispatchMeter = metrics.getMeter(METER_NAME)): SlotMetrics {
  let last: SlotReport | null = null;
  const reads = meter.createCounter(SLOT_METRICS.reads, { description: "The count of the reads of the grant of slots, by the kind of the read.", unit: "{read}" });
  meter
    .createObservableGauge(SLOT_METRICS.granted, { description: "The count of the slots of the grant that the dispatcher follows. It is 0 with no grant.", unit: "{slot}" })
    .addCallback((result) => {
      if (last !== null) result.observe(last.grant?.slots ?? 0);
    });
  meter.createObservableGauge(SLOT_METRICS.used, { description: "The count of the machines of the dispatcher, one for each slot.", unit: "{slot}" }).addCallback((result) => {
    if (last !== null && last.used !== null) result.observe(last.used);
  });
  return {
    record(slots) {
      const before = last?.read;
      last = slots;
      reads.add(1, { [SLOT_READ_ATTRIBUTE]: slots.read });
      if (slots.read === "same" || (slots.read === before && slots.read !== "new")) return;
      const good = slots.read === "new";
      logs.getLogger(METER_NAME).emit({
        eventName: SLOT_EVENT_NAME,
        severityNumber: good ? SeverityNumber.INFO : SeverityNumber.WARN,
        severityText: good ? "INFO" : "WARN",
        body: slots.error ?? `The host grants ${String(slots.grant?.slots ?? 0)} slots.`,
        attributes: {
          "runner_dispatch.prefix": prefix,
          [SLOT_READ_ATTRIBUTE]: slots.read,
          ...(slots.grant === null
            ? {}
            : { "runner_dispatch.slot.epoch": slots.grant.epoch, "runner_dispatch.slot.seq": slots.grant.seq, "runner_dispatch.slot.count": slots.grant.slots }),
        },
      });
    },
  };
}

/** This constant has the names of the gauges of the spares: the count that the pass asked for, the ready ones and all of them. */
export const SPARE_METRICS: Readonly<Record<"wanted" | "ready" | "total", string>> = Object.freeze({
  wanted: "runner_dispatch.spare.wanted",
  ready: "runner_dispatch.spare.ready",
  total: "runner_dispatch.spare.total",
});

/** This type records the spares of each pass. */
export interface SpareMetrics {
  /** This method records what one pass did with the spares. */
  record(spares: SpareReport): void;
}

/**
 * This function makes the gauges of the spares. They have the counts of the last pass.
 *
 * @param meter - The meter. The default is the meter of the one OpenTelemetry context of the process.
 * @returns The recorder of the spares
 */
export function spareMetrics(meter: DispatchMeter = metrics.getMeter(METER_NAME)): SpareMetrics {
  let last: SpareReport | null = null;
  const gauge = (key: keyof typeof SPARE_METRICS, description: string): void => {
    meter.createObservableGauge(SPARE_METRICS[key], { description, unit: "{machine}" }).addCallback((result) => {
      if (last !== null) result.observe(last[key]);
    });
  };
  gauge("wanted", "The count of the spares that the dispatcher asked for, in the free slots.");
  gauge("ready", "The count of the spares that a job can take.");
  gauge("total", "The count of the spares, also those that start or leave. Each one uses the memory of its host.");
  return {
    record(spares) {
      last = spares;
    },
  };
}

/** This constant is the name of the histogram of the time of a request for a claim. Its count by outcome gives the rate and the errors. */
export const CLAIM_METRIC = "runner_dispatch.claim.duration";

/** This constant is the name of the attribute of the outcome of a request for a claim. */
export const CLAIM_OUTCOME_ATTRIBUTE = "runner_dispatch.claim.outcome";

/** This constant is the event name of the log record of a refused claim. The start and the end of a silence of the arbiter have it too. */
export const CLAIM_EVENT_NAME = "runner_dispatch.claim";

/** This type records the requests for claims of each pass. */
export interface ClaimMetrics {
  /** This method records the requests of one pass. */
  record(claims: readonly ClaimAsk[]): void;
}

/**
 * This function makes the metric and the events of the claims.
 * The event is a log record. The function writes it for each refused claim, and one time for the start and for the end of a silence.
 *
 * @param prefix - The prefix of the dispatcher
 * @param meter - The meter. The default is the meter of the one OpenTelemetry context of the process.
 * @returns The recorder of the claims
 */
export function claimMetrics(prefix: string, meter: DispatchMeter = metrics.getMeter(METER_NAME)): ClaimMetrics {
  let silent = false;
  const duration = meter.createHistogram(CLAIM_METRIC, {
    description: "The time of a request for the claim of a job, by outcome.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] },
  });
  const emit = (ask: ClaimAsk, good: boolean, body: string): void =>
    logs.getLogger(METER_NAME).emit({
      eventName: CLAIM_EVENT_NAME,
      severityNumber: good ? SeverityNumber.INFO : SeverityNumber.WARN,
      severityText: good ? "INFO" : "WARN",
      body,
      attributes: {
        "runner_dispatch.prefix": prefix,
        [CLAIM_OUTCOME_ATTRIBUTE]: ask.outcome,
        "runner_dispatch.claim.job_id": ask.jobId,
        ...(ask.holder === null ? {} : { "runner_dispatch.claim.holder": ask.holder }),
      },
    });
  return {
    record(claims) {
      for (const ask of claims) {
        duration.record(ask.ms / 1000, { [CLAIM_OUTCOME_ATTRIBUTE]: ask.outcome });
        const now = ask.outcome === "silent";
        if (now !== silent) emit(ask, !now, now ? "The arbiter of the claims gave no answer. The dispatcher makes no machine." : "The arbiter of the claims gives answers again.");
        silent = now;
        if (ask.outcome === "refused") emit(ask, true, `The dispatcher ${ask.holder ?? ""} has the claim of the job ${String(ask.jobId)}.`);
      }
    },
  };
}

/** This constant is the name of the metric of the count, in the names of the OpenTelemetry semantic conventions. */
export const DOUBLE_STARTS_METRIC = "runner_dispatch.double_starts";

/** This constant is the name of the metric of the count of the dispatchers with a start in the logs. */
export const DOUBLE_STARTS_DISPATCHERS_METRIC = "runner_dispatch.double_starts.dispatchers";

/** This constant is the least count of dispatchers with a start that a count joins. */
export const DOUBLE_STARTS_DISPATCHERS_MIN = 2;

/**
 * This function tells if a count joins the starts of two dispatchers or more. A count with no join has no data.
 * One log of one dispatcher, an empty log and records with no job id give a count with no join.
 *
 * @param starts - The count of the double starts
 * @returns `true` when the count sees two dispatchers or more and one job or more
 */
export function isJoined(starts: DoubleStarts): boolean {
  return starts.dispatchers.length >= DOUBLE_STARTS_DISPATCHERS_MIN && starts.jobs > 0;
}

/** This type is the part of an observable gauge of OpenTelemetry that the metric uses. */
export interface GaugeResult {
  /** This method records one value. */
  observe(value: number): void;
}

/** This type is the part of a meter of OpenTelemetry that the metric uses. The meter of `@opentelemetry/api` has this shape. */
export interface GaugeMeter {
  /** This method makes an observable gauge. */
  createObservableGauge(
    name: string,
    options: { readonly description: string; readonly unit: string },
  ): { addCallback(callback: (result: GaugeResult) => void): void };
}

/**
 * This function adds the metrics of the count to a meter: two observable gauges.
 * The gauge of the count has the unit `{job}`. It records no value for a count with no join.
 * The gauge of the dispatchers with a start has the unit `{dispatcher}`. An alert on a value under 2 finds a count with no data.
 *
 * At each collection, the gauges read the last count. They record no value before the first count.
 *
 * @param meter - The meter, for example the meter of the one OpenTelemetry context of the process
 * @param read - This function gives the last count, or `null` when there is no count
 */
export function observeDoubleStarts(meter: GaugeMeter, read: () => DoubleStarts | null): void {
  meter
    .createObservableGauge(DOUBLE_STARTS_METRIC, {
      description: "The count of the jobs that had machines of two dispatchers or more at one time. The value 0 is the correct value.",
      unit: "{job}",
    })
    .addCallback((result) => {
      const last = read();
      if (last !== null && isJoined(last)) result.observe(last.count);
    });
  meter
    .createObservableGauge(DOUBLE_STARTS_DISPATCHERS_METRIC, {
      description: "The count of the dispatchers with a start in the logs of the count. A value under 2 is a count with no data.",
      unit: "{dispatcher}",
    })
    .addCallback((result) => {
      const last = read();
      if (last !== null) result.observe(last.dispatchers.length);
    });
}
