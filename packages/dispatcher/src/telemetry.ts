/**
 * The metrics of the machines and of the alarms of a dispatcher, through the OpenTelemetry API.
 *
 * The metrics go to the one OpenTelemetry context of the process. Without such a context, the meter of the API does nothing.
 * The gauges have the value of each alarm, thus a saved query of a metric store can give the same alarm with `ALARM_QUERIES`.
 */
import { ALARM_RULES, type AlarmChange, type AlarmKind, type AlarmNote, type MachineFacts } from "@mark1russell7/runner-dispatch";
import { logs, metrics, SeverityNumber, type Meter } from "@opentelemetry/api";

/** This constant is the name of the meter and of the logger of the dispatcher. */
export const METER_NAME = "runner-dispatch";

/** This constant is the name of the counter of the ends of the machines. */
export const MACHINE_ENDS_METRIC = "runner_dispatch.machine.ends";

/** This constant is the name of the histogram of the time from the start of a machine to its first IPv4 address. */
export const MACHINE_ADDRESS_METRIC = "runner_dispatch.machine.address.duration";

/** This constant is the name of the histogram of the bytes that a machine got from the network in its life. */
export const MACHINE_RECEIVED_METRIC = "runner_dispatch.machine.received";

/** This constant is the name of the histogram of the bytes that a machine sent to the network in its life. */
export const MACHINE_SENT_METRIC = "runner_dispatch.machine.sent";

/** This constant has the limits of the buckets of the traffic: from 10 MB to 20 GB. */
const TRAFFIC_BUCKETS = [1e7, 3e7, 1e8, 2e8, 5e8, 1e9, 2e9, 5e9, 1e10, 2e10];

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
  const received = meter.createHistogram(MACHINE_RECEIVED_METRIC, {
    description: "The bytes that a machine got from the network, from its start to the last read of the provider.",
    unit: "By",
    advice: { explicitBucketBoundaries: TRAFFIC_BUCKETS },
  });
  const sent = meter.createHistogram(MACHINE_SENT_METRIC, {
    description: "The bytes that a machine sent to the network, from its start to the last read of the provider.",
    unit: "By",
    advice: { explicitBucketBoundaries: TRAFFIC_BUCKETS },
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
      for (const each of facts.traffic) {
        received.record(each.received, sized(each.size));
        sent.record(each.sent, sized(each.size));
      }
    },
  };
}
