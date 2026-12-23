/**
 * The spans of the requests of a pass, through `@mark1russell7/otel-ts`.
 *
 * Each request to a port of the dispatcher gets one span. The span is a child of the active span, for example the span of the pass.
 * Without an OpenTelemetry SDK in the process, a span does nothing and the request operates as before.
 */
import { ATTR_ERROR_TYPE, ERROR_TYPE_VALUE_OTHER } from "@mark1russell7/otel-ts/semconv";
import { runInLinkedSpan } from "@mark1russell7/otel-ts/spans";
import { SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";
import type { RunKey } from "./records.ts";

/** This constant is the name of the tracer of the package. */
const TRACER_NAME = "@mark1russell7/runner-dispatch";

/** This type names a request with a span. The name of its span is `runner_dispatch.` and this name. */
export type SpanRequest = "machines" | "views" | "register" | "remove" | "make" | "destroy" | "claim" | "spares" | "cache";

/** This constant has the names of the attributes of the spans, from the semantic conventions of OpenTelemetry where they have one. */
export const REQUEST_ATTRIBUTES: Readonly<
  Record<"machine" | "run" | "owner" | "repository" | "attempt" | "size" | "runner" | "views" | "failed" | "count" | "job" | "granted" | "ready" | "spares" | "cacheKind" | "cacheName", string>
> = Object.freeze({
  machine: "cicd.worker.name",
  run: "cicd.pipeline.run.id",
  owner: "vcs.owner.name",
  repository: "vcs.repository.name",
  attempt: "runner_dispatch.run.attempt",
  size: "runner_dispatch.machine.size",
  runner: "runner_dispatch.runner.id",
  views: "runner_dispatch.view.count",
  failed: "runner_dispatch.view.failed",
  count: "runner_dispatch.machine.count",
  job: "cicd.pipeline.task.run.id",
  granted: "runner_dispatch.claim.granted",
  ready: "runner_dispatch.spare.ready",
  spares: "runner_dispatch.spare.count",
  cacheKind: "runner_dispatch.cache.kind",
  cacheName: "runner_dispatch.cache.name",
});

/** This function gives the attributes of a repository from its name `owner/name`. */
export function repositoryAttributes(repository: string): Attributes {
  const split = repository.indexOf("/");
  if (split < 0) return { [REQUEST_ATTRIBUTES.repository]: repository };
  return { [REQUEST_ATTRIBUTES.owner]: repository.slice(0, split), [REQUEST_ATTRIBUTES.repository]: repository.slice(split + 1) };
}

/** This function gives the attributes of a run: its repository, its id and its try. */
export function runAttributes(run: RunKey): Attributes {
  return { ...repositoryAttributes(run.repository), [REQUEST_ATTRIBUTES.run]: String(run.runId), [REQUEST_ATTRIBUTES.attempt]: run.runAttempt };
}

/** This function gives the class of an error, for the attribute `error.type`. */
const typeOf = (error: unknown): string => (error instanceof Error && error.name !== "" ? error.name : ERROR_TYPE_VALUE_OTHER);

/**
 * This function sends one request in its span. A request that throws sets the status of the span to ERROR, and the error goes on.
 * The span records the message of the error. Thus the caller removes each secret from an error before it leaves `send`.
 *
 * @param request - The name of the request
 * @param attributes - The attributes of the span at its start. No attribute has a one-job configuration.
 * @param send - The function that sends the request
 * @returns The answer of the request
 */
export function sendInSpan<T>(request: SpanRequest, attributes: Attributes, send: () => Promise<T>): Promise<T> {
  return runInLinkedSpan(
    `runner_dispatch.${request}`,
    [],
    async () => {
      try {
        return await send();
      } catch (error) {
        trace.getActiveSpan()?.setAttribute(ATTR_ERROR_TYPE, typeOf(error));
        throw error;
      }
    },
    { root: false, attributes, tracer: trace.getTracer(TRACER_NAME) },
  );
}

/** This function adds facts of the answer to the span of the request in work. A count of failures sets its status to ERROR. */
export function noteAnswer(attributes: Attributes, failed = 0): void {
  const span = trace.getActiveSpan();
  span?.setAttributes(attributes);
  if (failed > 0) span?.setStatus({ code: SpanStatusCode.ERROR, message: `Failed views: ${String(failed)}.` });
}
