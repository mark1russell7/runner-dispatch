/**
 * The lines of the log of a program, and the OpenTelemetry log record of each line.
 *
 * The program writes each line as JSON to its log, because the command `runner-dispatch-measures` reads these lines.
 * It also writes each line of the service as a log record with an event name. The record has a severity and the trace of its pass.
 */
import type { AlarmChange, JobMeasure, JobSpans, MachineMeasure, MachineSpans, PassReport, PeerMeasure, Span } from "@mark1russell7/runner-dispatch";
import type { PartialJobList, PartialRunList, RunnerGroupCheck } from "@mark1russell7/runner-dispatch/github";
import type { PrivilegeCheck } from "@mark1russell7/runner-dispatch/proxmox-client";
import type { Finding } from "@mark1russell7/service";
import { redactSecrets } from "@mark1russell7/text/redact";
import { logs, SeverityNumber, type Attributes } from "@opentelemetry/api";
import type { AppCheck } from "./app-credential.ts";
import { GITHUB_ATTRIBUTES, type GitHubWait } from "./github-calls.ts";
import type { RoundResult } from "./index.ts";
import { leftoverRuns, METER_NAME, outcomeOf, reportAttributes } from "./telemetry.ts";

/** This record is one line of the log of a program. No line has a secret or a one-job configuration. */
export type LogLine =
  | { readonly event: "pass"; readonly report: Omit<PassReport, "lives" | "jobs" | "memory">; readonly machines: number; readonly jobs: number }
  | { readonly event: "machine-measure"; readonly record: MachineMeasure; readonly spans: MachineSpans }
  | { readonly event: "job-measure"; readonly record: JobMeasure; readonly spans: JobSpans }
  | { readonly event: "peer-measure"; readonly record: PeerMeasure }
  | { readonly event: "alarm"; readonly alarm: AlarmChange }
  | { readonly event: "privileges"; readonly check: PrivilegeCheck }
  | { readonly event: "pass-failed"; readonly failures: number; readonly text: string }
  | { readonly event: "problem"; readonly text: string }
  | { readonly event: "github-app"; readonly check: AppCheck }
  | { readonly event: "github-wait"; readonly wait: GitHubWait; readonly credential: string }
  | { readonly event: "partial-run-list"; readonly list: PartialRunList }
  | { readonly event: "partial-job-list"; readonly list: PartialJobList }
  | { readonly event: "runner-group"; readonly check: RunnerGroupCheck }
  | { readonly event: "round"; readonly result: RoundResult }
  | { readonly event: "declaration"; readonly findings: readonly Pick<Finding, "rule" | "scope" | "verdict">[] };

/** This type names the severity of a log record. */
type Severity = "INFO" | "WARN" | "ERROR";

/** This record is the content of a log record: its severity, its sentence and its attributes. */
interface Content {
  readonly severity: Severity;
  readonly body: string;
  readonly attributes: Attributes;
}

/** This function gives the event name of the log record of a line, for example `runner_dispatch.machine_measure`. */
export const eventNameOf = (event: LogLine["event"]): string => `runner_dispatch.${event.replaceAll("-", "_")}`;

/** This function gives the attributes of the spans of a record: the longest time of each phase, in seconds. An unknown time has no attribute. */
const spanAttributes = (part: "machine" | "job", spans: Readonly<Record<string, Span | null>>): Attributes =>
  Object.fromEntries(Object.entries(spans).flatMap(([phase, span]) => (span === null || span.high === null ? [] : [[`runner_dispatch.${part}.${phase}.seconds`, span.high / 1000]])));

/** This function gives the attributes of a partial list. */
const listAttributes = (list: PartialRunList | PartialJobList): Attributes => ({
  "runner_dispatch.list.read": list.read,
  "runner_dispatch.list.count": list.count,
  "runner_dispatch.list.changed": list.changed,
  "runner_dispatch.list.total": list.total,
});

/** This function gives the attributes of a repository from its name `owner/name`, with the names of the semantic conventions. */
const repositoryAttributes = (repository: string): Attributes => {
  const [owner = "", name = ""] = repository.split("/");
  return { "vcs.owner.name": owner, "vcs.repository.name": name };
};

/**
 * This function gives the content of the log record of a line, or `null` for a line with no record of its own.
 * An alarm has its event from `emitAlarmEvent`. The lines of a check, of a round and of the declaration come from a mode
 * or a time with no export.
 */
function contentOf(line: LogLine): Content | null {
  switch (line.event) {
    case "alarm":
    case "github-app":
    case "privileges":
    case "runner-group":
    case "round":
    case "declaration":
      return null;
    case "pass": {
      const { report } = line;
      const outcome = outcomeOf(report);
      const failed = report.failures.map((each) => `${each.request}${each.target === "" ? "" : ` ${each.target}`}: ${each.text}`);
      return {
        severity: outcome === "ok" ? "INFO" : "WARN",
        body: `The pass ended with the outcome ${outcome}. Machines made: ${String(report.made.length)}. Destroys: ${String(report.destroys.length)}. Failed requests: ${String(failed.length)}.`,
        attributes: {
          ...reportAttributes(report, line.machines, line.jobs),
          "runner_dispatch.pass.made.names": report.made.map((each) => each.name),
          "runner_dispatch.pass.destroys.names": [...report.destroys],
          "runner_dispatch.pass.failures.texts": failed,
          "runner_dispatch.pass.leftover.runs": leftoverRuns(report.waits),
          ...(report.first === undefined || report.first.error === null ? {} : { "runner_dispatch.pass.first.error": report.first.error }),
        },
      };
    }
    case "machine-measure": {
      const { record, spans } = line;
      return {
        severity: "INFO",
        body: `The machine ${record.machine} ended with the event ${record.end ?? "unknown"}.`,
        attributes: {
          "cicd.worker.name": record.machine,
          "cicd.pipeline.run.id": String(record.run.runId),
          ...repositoryAttributes(record.run.repository),
          ...(record.jobId === undefined ? {} : { "cicd.pipeline.task.run.id": String(record.jobId) }),
          ...(record.size === null ? {} : { "runner_dispatch.machine.size": record.size }),
          ...(record.end === null ? {} : { "runner_dispatch.machine.end": record.end }),
          ...(typeof record.address === "number" ? { "runner_dispatch.machine.address.seconds": record.address } : {}),
          ...spanAttributes("machine", { ...spans }),
        },
      };
    }
    case "job-measure": {
      const { record, spans } = line;
      return {
        severity: "INFO",
        body: `The job ${String(record.jobId)} of ${record.repository} ended.`,
        attributes: {
          "cicd.pipeline.run.id": String(record.runId),
          "cicd.pipeline.task.run.id": String(record.jobId),
          ...repositoryAttributes(record.repository),
          ...(record.runner === null ? {} : { "cicd.worker.name": record.runner }),
          ...spanAttributes("job", { ...spans }),
        },
      };
    }
    case "peer-measure":
      return {
        severity: "INFO",
        body: `The counts of the other dispatchers changed. Covered jobs: ${String(line.record.covered)}. Early jobs: ${String(line.record.after)}.`,
        attributes: { "runner_dispatch.peer.covered": line.record.covered, "runner_dispatch.peer.after": line.record.after },
      };
    case "pass-failed":
      return { severity: "ERROR", body: line.text, attributes: { "runner_dispatch.pass.failed_in_row": line.failures } };
    case "problem":
      return { severity: "WARN", body: line.text, attributes: {} };
    case "github-wait": {
      const { waitMs, remaining, refusals } = line.wait;
      return {
        severity: "WARN",
        body: `The limit of the rate of GitHub holds the calls for ${String(Math.ceil(waitMs / 1000))} seconds.`,
        attributes: {
          [GITHUB_ATTRIBUTES.credential]: line.credential,
          "runner_dispatch.github.wait.seconds": waitMs / 1000,
          "runner_dispatch.github.refusals": refusals,
          ...(remaining === null ? {} : { "runner_dispatch.github.remaining": remaining }),
        },
      };
    }
    case "partial-run-list":
      return {
        severity: "WARN",
        body: `The list of the runs of ${line.list.repository} was partial.`,
        attributes: { ...repositoryAttributes(line.list.repository), "runner_dispatch.list.status": line.list.status, ...listAttributes(line.list) },
      };
    case "partial-job-list":
      return {
        severity: "WARN",
        body: `The list of the jobs of a run of ${line.list.repository} was partial.`,
        attributes: { ...repositoryAttributes(line.list.repository), "cicd.pipeline.run.id": String(line.list.runId), ...listAttributes(line.list) },
      };
  }
}

/** This function removes each secret from the texts of attributes. */
const clean = (attributes: Attributes, secrets: readonly string[]): Attributes =>
  Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => {
      if (typeof value === "string") return [key, redactSecrets(value, secrets)];
      if (Array.isArray(value)) return [key, value.map((each) => (typeof each === "string" ? redactSecrets(each, secrets) : each)) as string[]];
      return [key, value];
    }),
  );

/**
 * This function writes a line of the log as a log record, through the one OpenTelemetry context of the process.
 * The record has the trace of the active span, for example the span of the pass. Without a logger provider, the function does nothing.
 *
 * @param line - The line
 * @param prefix - The prefix of the dispatcher, which tells two dispatchers apart
 * @param secrets - The secrets of the program. No text of the record has one of them.
 */
export function emitLogLine(line: LogLine, prefix: string, secrets: readonly string[]): void {
  const content = contentOf(line);
  if (content === null) return;
  logs.getLogger(METER_NAME).emit({
    eventName: eventNameOf(line.event),
    severityNumber: SeverityNumber[content.severity],
    severityText: content.severity,
    body: redactSecrets(content.body, secrets),
    attributes: { "runner_dispatch.prefix": prefix, ...clean(content.attributes, secrets) },
  });
}
