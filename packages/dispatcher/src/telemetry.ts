/**
 * The spans of the passes, and the metrics of the passes, the machines, the jobs and the alarms, through the OpenTelemetry API.
 *
 * The metrics go to the one OpenTelemetry context of the process. Without such a context, the meter of the API does nothing.
 * The gauges have the value of each alarm, thus a saved query of a metric store can give the same alarm with `ALARM_QUERIES`.
 */
import { ATTR_ERROR_TYPE } from "@mark1russell7/otel-ts/semconv";
import { runInLinkedSpan } from "@mark1russell7/otel-ts/spans";
import {
  ALARM_RULES,
  MACHINE_STATES,
  runLabel,
  type AlarmChange,
  type AlarmKind,
  type AlarmNote,
  type ClaimAsk,
  type DoubleStarts,
  type JobSpans,
  type MachineFacts,
  type MachineSpans,
  type PassReport,
  type PlannedWait,
  type SlotReport,
  type Span,
  type SpareReport,
} from "@mark1russell7/runner-dispatch";
import { logs, metrics, SeverityNumber, SpanStatusCode, trace, type Attributes, type Meter } from "@opentelemetry/api";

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

/** This constant is the name of the histogram of the highest memory of a machine on its host. */
export const MACHINE_HOST_MEMORY_METRIC = "runner_dispatch.machine.host.memory.peak";

/** This constant has the limits of the buckets of the memory of a machine: from 0.5 GiB to 64 GiB. */
const MEMORY_BUCKETS = [0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 64].map((gib) => gib * 2 ** 30);

/** This constant is the attribute of the name of a job, from the OpenTelemetry semantic conventions. */
export const JOB_NAME_ATTRIBUTE = "cicd.pipeline.task.name";

/** This constant is the name of the attribute that is `true` for a machine from a spare. The count of the histogram then gives the part of the starts with a spare. */
export const MACHINE_SPARE_ATTRIBUTE = "runner_dispatch.machine.spare";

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

/** This constant has the names of the metrics of the report of a pass. */
export const PASS_METRICS: Readonly<
  Record<
    | "duration"
    | "failures"
    | "made"
    | "destroys"
    | "removals"
    | "adopted"
    | "machines"
    | "waiting"
    | "firstRuns"
    | "firstMachines"
    | "firstBadLines"
    | "machinePhase"
    | "jobPhase",
    string
  >
> = Object.freeze({
  duration: "runner_dispatch.pass.duration",
  failures: "runner_dispatch.request.failures",
  made: "runner_dispatch.machine.made",
  destroys: "runner_dispatch.machine.destroys",
  removals: "runner_dispatch.runner.removals",
  adopted: "runner_dispatch.machine.adopted",
  machines: "runner_dispatch.machine.count",
  waiting: "runner_dispatch.job.waiting",
  firstRuns: "runner_dispatch.first.runs",
  firstMachines: "runner_dispatch.first.machines",
  firstBadLines: "runner_dispatch.first.bad_lines",
  machinePhase: "runner_dispatch.machine.phase.duration",
  jobPhase: "runner_dispatch.job.phase.duration",
});

/** This constant has the names of the attributes of the metrics. No attribute has the name of a machine or the id of a run. */
export const ATTRIBUTES: Readonly<Record<"end" | "size" | "address" | "outcome" | "request" | "state" | "reason" | "phase", string>> = Object.freeze({
  end: "runner_dispatch.machine.end",
  size: "runner_dispatch.machine.size",
  address: "runner_dispatch.machine.address",
  outcome: "runner_dispatch.pass.outcome",
  request: "runner_dispatch.request.name",
  state: "runner_dispatch.machine.state",
  reason: "runner_dispatch.wait.reason",
  phase: "runner_dispatch.phase",
});

/** This constant is the name of the gauge of the setting `capacity`: the largest count of machines. */
export const CAPACITY_METRIC = "runner_dispatch.machine.capacity";

/** This constant is the name of the span of a pass. */
export const PASS_SPAN = "runner_dispatch.pass";

/** This type tells how a pass ended. A pass with a failed request is `failed`, and a pass that its signal stopped is `cut`. */
export type PassOutcome = "ok" | "failed" | "cut";

/** This function gives the end of a pass. */
export const outcomeOf = (report: Pick<PassReport, "cut" | "failures">): PassOutcome => (report.cut ? "cut" : report.failures.length > 0 ? "failed" : "ok");

/** This function gives the count of the queued jobs that got no machine in a pass. */
const waitingJobs = (waits: readonly PlannedWait[]): number => waits.reduce((sum, wait) => sum + wait.jobs, 0);

/** This function gives the waits of the runs that a pass holds back: their pull request is merged or closed, and other work waits. */
const leftoversOf = (waits: readonly PlannedWait[]): readonly PlannedWait[] => waits.filter((wait) => wait.reason === "leftover");

/** This function gives the id of each run that a pass holds back, for the log record of the pass. A run has its id one time. */
export const leftoverRuns = (waits: readonly PlannedWait[]): string[] => [...new Set(leftoversOf(waits).map((wait) => String(wait.run.runId)))];

/** This function gives the attributes of a report, for the span and for the log record of its pass. */
export const reportAttributes = (report: Omit<PassReport, "lives" | "jobs">, machines: number, jobs: number): Attributes => ({
  [ATTRIBUTES.outcome]: outcomeOf(report),
  ...(report.stopped === null ? {} : { "runner_dispatch.pass.stopped": report.stopped }),
  "runner_dispatch.pass.machines": machines,
  "runner_dispatch.pass.jobs": jobs,
  "runner_dispatch.pass.made": report.made.length,
  "runner_dispatch.pass.destroys": report.destroys.length,
  "runner_dispatch.pass.removals": report.removals.length,
  "runner_dispatch.pass.adopted": report.adopted.length,
  "runner_dispatch.pass.waiting": waitingJobs(report.waits),
  "runner_dispatch.pass.leftover": waitingJobs(leftoversOf(report.waits)),
  "runner_dispatch.pass.failures": report.failures.length,
  ...(report.first === undefined
    ? {}
    : {
        "runner_dispatch.pass.first.runs": report.first.runs,
        "runner_dispatch.pass.first.machines": report.first.made,
        "runner_dispatch.pass.first.bad_lines": report.first.bad,
      }),
});

/**
 * This function does one pass in its span, and it reads the report in the same span. Thus each log record of the report has the trace of its pass.
 * The span is the root of a new trace. A pass that is cut or has a failed request sets the status of the span to ERROR.
 *
 * @param prefix - The prefix of the dispatcher, which tells two dispatchers apart
 * @param pass - The function that does the pass
 * @param onReport - The reader of the report
 * @returns The report of the pass
 */
export function tracedPass(prefix: string, pass: () => Promise<PassReport>, onReport: (report: PassReport) => void): Promise<PassReport> {
  return runInLinkedSpan(
    PASS_SPAN,
    [],
    async () => {
      const report = await pass();
      const span = trace.getActiveSpan();
      const outcome = outcomeOf(report);
      span?.setAttributes(reportAttributes(report, report.lives.length, report.jobs.length));
      if (outcome !== "ok") {
        span?.setAttribute(ATTR_ERROR_TYPE, outcome);
        span?.setStatus({
          code: SpanStatusCode.ERROR,
          message: outcome === "cut" ? "The signal stopped the pass before each request started." : `Failed requests of the pass: ${String(report.failures.length)}.`,
        });
      }
      onReport(report);
      return report;
    },
    { tracer: trace.getTracer(METER_NAME), attributes: { "runner_dispatch.prefix": prefix } },
  );
}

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

/** This record has the facts of one pass for the metrics of its report. */
export interface PassFacts {
  /** This field is the report of the pass. */
  readonly report: PassReport;
  /** This field is the time of the pass, in seconds. */
  readonly seconds: number;
  /** This list has the size and the spans of each machine whose record the pass completed. */
  readonly machines: readonly { readonly size: string | null; readonly spans: MachineSpans }[];
  /** This list has the spans of each job whose record the pass completed. */
  readonly jobs: readonly JobSpans[];
}

/** This type is the recorder of the metrics. */
export interface DispatchMetrics {
  /** This method records the facts of the machines and the values of the alarms of one pass. With `pass`, it also records the report. */
  record(facts: MachineFacts, alarms: AlarmNote, pass?: PassFacts): void;
}

/** This table has each reason that queued jobs wait for. The gauge has a value for each one, thus a reason with no job goes back to 0. */
const NO_WAITS: Readonly<Record<PlannedWait["reason"], number>> = Object.freeze({ trust: 0, label: 0, stop: 0, provider: 0, backoff: 0, capacity: 0, slots: 0, after: 0, claim: 0, arbiter: 0, leftover: 0 });

/** This list has the bounds of the time of a phase of a machine or of a job, in seconds. */
const PHASE_BOUNDARIES = [5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200];

/** This function gives a key for a run. Two runs of two repositories have two keys. */
const runKey = (run: { readonly repository: string; readonly runId: number; readonly runAttempt: number }): string => `${run.repository.toLowerCase()} ${runLabel(run)}`;

/**
 * This function makes the metrics of a dispatcher on a meter.
 *
 * @param meter - The meter. The default is the meter of the one OpenTelemetry context of the process.
 * @param capacity - The setting `capacity` of the dispatcher. Without it, there is no gauge of the capacity.
 * @returns The recorder of the metrics
 */
export function dispatchMetrics(meter: DispatchMeter = metrics.getMeter(METER_NAME), capacity?: number): DispatchMetrics {
  if (capacity !== undefined) {
    meter
      .createObservableGauge(CAPACITY_METRIC, { description: "The largest count of machines that the settings of the dispatcher permit.", unit: "{machine}" })
      .addCallback((result) => result.observe(capacity));
  }
  const ends = meter.createCounter(MACHINE_ENDS_METRIC, { description: "The count of the machines that ended their work, by the kind of the end.", unit: "{machine}" });
  const address = meter.createHistogram(MACHINE_ADDRESS_METRIC, {
    description: "The time from the start of a machine to its first IPv4 address.",
    unit: "s",
    advice: { explicitBucketBoundaries: [5, 10, 20, 30, 45, 60, 90, 120, 180, 300, 600] },
  });
  const duration = meter.createHistogram(PASS_METRICS.duration, {
    description: "The time of one pass, by its outcome. Its count is the count of the passes.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60] },
  });
  const failures = meter.createCounter(PASS_METRICS.failures, { description: "The count of the failed requests of the passes, by the name of the request.", unit: "{request}" });
  const made = meter.createCounter(PASS_METRICS.made, { description: "The count of the machines that the passes asked the provider to make.", unit: "{machine}" });
  const destroys = meter.createCounter(PASS_METRICS.destroys, { description: "The count of the requests to destroy a machine.", unit: "{request}" });
  const removals = meter.createCounter(PASS_METRICS.removals, { description: "The count of the requests to remove a registration of a runner.", unit: "{request}" });
  const adopted = meter.createCounter(PASS_METRICS.adopted, { description: "The count of the machines that the dispatcher found at the provider and did not know.", unit: "{machine}" });
  const firstRuns = meter.createCounter(PASS_METRICS.firstRuns, { description: "The count of the runs of the first list that started to want a machine.", unit: "{run}" });
  const firstMachines = meter.createCounter(PASS_METRICS.firstMachines, { description: "The count of the machines that the passes made for a run of the first list.", unit: "{machine}" });
  const machinePhase = meter.createHistogram(PASS_METRICS.machinePhase, {
    description: "The longest time of each phase of a machine that the reads permit.",
    unit: "s",
    advice: { explicitBucketBoundaries: PHASE_BOUNDARIES },
  });
  const jobPhase = meter.createHistogram(PASS_METRICS.jobPhase, {
    description: "The longest time that a job was in the queue or operated, as the reads permit.",
    unit: "s",
    advice: { explicitBucketBoundaries: PHASE_BOUNDARIES },
  });
  let last: PassReport | null = null;
  let named: ReadonlySet<string> = new Set();
  meter
    .createObservableGauge(PASS_METRICS.machines, { description: "The count of the machines of the dispatcher after the last pass, by their state.", unit: "{machine}" })
    .addCallback((result) => {
      if (last === null) return;
      for (const state of MACHINE_STATES) result.observe(last.lives.filter((each) => each.life.state === state).length, { [ATTRIBUTES.state]: state });
    });
  meter
    .createObservableGauge(PASS_METRICS.waiting, { description: "The count of the queued jobs that got no machine in the last pass, by the reason.", unit: "{job}" })
    .addCallback((result) => {
      if (last === null) return;
      const counts: Record<string, number> = { ...NO_WAITS };
      for (const wait of last.waits) counts[wait.reason] = (counts[wait.reason] ?? 0) + wait.jobs;
      for (const [reason, count] of Object.entries(counts)) result.observe(count, { [ATTRIBUTES.reason]: reason });
    });
  meter
    .createObservableGauge(PASS_METRICS.firstBadLines, { description: "The count of the bad lines of the first list in the last pass.", unit: "{line}" })
    .addCallback((result) => {
      if (last?.first !== undefined) result.observe(last.first.bad);
    });
  const start = meter.createHistogram(MACHINE_START_METRIC, {
    description: "The time from the request for a machine to the first read that shows its runner.",
    unit: "s",
    advice: { explicitBucketBoundaries: [5, 10, 20, 30, 45, 60, 90, 120, 180, 300, 600] },
  });
  const memory = meter.createHistogram(MACHINE_MEMORY_METRIC, {
    description: "The highest memory in use in the guest of a machine, from one read in each pass.",
    unit: "By",
    advice: { explicitBucketBoundaries: MEMORY_BUCKETS },
  });
  const hostMemory = meter.createHistogram(MACHINE_HOST_MEMORY_METRIC, {
    description: "The highest memory of a machine on its host, with the memory of the hypervisor process, from one read in each pass.",
    unit: "By",
    advice: { explicitBucketBoundaries: MEMORY_BUCKETS },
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
  const phases = (spans: Readonly<Record<string, Span | null>>, write: (seconds: number, phase: Attributes) => void): void => {
    for (const [phase, span] of Object.entries(spans)) {
      // Without the earliest time of the first event, the records do not know the longest time.
      if (span !== null && span.high !== null) write(span.high / 1000, { [ATTRIBUTES.phase]: phase });
    }
  };
  const recordPass = ({ report, seconds, machines, jobs }: PassFacts): void => {
    last = report;
    duration.record(seconds, { [ATTRIBUTES.outcome]: outcomeOf(report) });
    for (const failure of report.failures) failures.add(1, { [ATTRIBUTES.request]: failure.request });
    // A first list that the pass cannot read does not fail the pass. It is a failed request of its own name.
    if (report.first !== undefined && report.first.error !== null) failures.add(1, { [ATTRIBUTES.request]: "first-list" });
    for (const machine of report.made) made.add(1, sized(machine.size));
    if (report.destroys.length > 0) destroys.add(report.destroys.length);
    if (report.removals.length > 0) removals.add(report.removals.length);
    if (report.adopted.length > 0) adopted.add(report.adopted.length);
    // A run of the first list stays in the reports until its jobs have machines. The counter takes it only at its entry.
    const now = new Set((report.wanted ?? []).flatMap((each) => (each.line === null ? [] : [runKey(each.run)])));
    const entered = [...now].filter((key) => !named.has(key)).length;
    // A pass that could not read the list, the machines or a repository, or that the stop switch held, does not know that a run left.
    const blind = !report.listed || report.stopped !== false || (report.first !== undefined && report.first.error !== null);
    const viewed = new Set(report.viewed.map((repository) => repository.toLowerCase()));
    for (const key of named) if (blind || !viewed.has(key.slice(0, key.indexOf(" ")))) now.add(key);
    named = now;
    // The first point of each counter has the value 0, thus a metric store shows that the first list is on.
    if (report.first !== undefined) {
      firstRuns.add(entered);
      firstMachines.add(report.first.made);
    }
    for (const machine of machines) phases({ ...machine.spans }, (value, phase) => machinePhase.record(value, { ...phase, ...sized(machine.size) }));
    for (const job of jobs) phases({ ...job }, (value, phase) => jobPhase.record(value, phase));
  };
  return {
    record(facts, alarms, pass) {
      if (pass !== undefined) recordPass(pass);
      values = alarms.values;
      for (const each of facts.ends) {
        ends.add(1, { [ATTRIBUTES.end]: each.end, ...sized(each.size), [ATTRIBUTES.address]: each.addressed === null ? "unknown" : each.addressed ? "present" : "absent" });
      }
      for (const each of facts.addresses) address.record(each.seconds, sized(each.size));
      for (const each of facts.starts ?? []) start.record(each.seconds, { [MACHINE_SPARE_ATTRIBUTE]: each.spare, ...sized(each.size) });
      const ofJob = (each: { readonly size: string | null; readonly job: string | null }) => ({ ...sized(each.size), ...(each.job === null ? {} : { [JOB_NAME_ATTRIBUTE]: each.job }) });
      for (const each of facts.peaks ?? []) memory.record(each.guestMb * 2 ** 20, ofJob(each));
      for (const each of facts.hostPeaks ?? []) hostMemory.record(each.hostMb * 2 ** 20, ofJob(each));
      for (const each of facts.traffic) {
        received.record(each.received, sized(each.size));
        sent.record(each.sent, sized(each.size));
      }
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
