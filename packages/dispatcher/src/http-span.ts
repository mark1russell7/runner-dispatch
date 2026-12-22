/**
 * The span and the time of each HTTP exchange of the dispatcher, with GitHub and with Proxmox VE.
 *
 * The span is a CLIENT span of `tracedFetch` of `@mark1russell7/otel-ts`, with the HTTP names of the semantic conventions.
 * The time goes to the histogram `http.client.request.duration` of the same conventions.
 * No header and no body of an exchange goes into the telemetry. No trace header goes to the server.
 */
import {
  ATTR_ERROR_TYPE,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ERROR_TYPE_VALUE_OTHER,
} from "@mark1russell7/otel-ts/semconv";
import { tracedFetch } from "@mark1russell7/otel-ts/spans";
import { metrics, trace, type Attributes, type Histogram } from "@opentelemetry/api";
import { METER_NAME } from "./telemetry.ts";

/** This constant is the name of the histogram of the time of an HTTP exchange, from the semantic conventions. */
export const HTTP_DURATION_METRIC = "http.client.request.duration";

// The check of the runner group sends its exchanges before `run()` sets the meter provider. An instrument of the API
// before that stays with no effect. Thus each meter provider has its own instrument.
const histograms = new WeakMap<object, Histogram>();

const histogram = (): Histogram => {
  const provider = metrics.getMeterProvider();
  let found = histograms.get(provider);
  if (found === undefined) {
    found = provider.getMeter(METER_NAME).createHistogram(HTTP_DURATION_METRIC, {
      description: "The time of one HTTP exchange with GitHub or with Proxmox VE.",
      unit: "s",
      advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10] },
    });
    histograms.set(provider, found);
  }
  return found;
};

/** This record is the part of an exchange that its span shows. */
export interface ExchangeTarget {
  /** This field is the method. */
  readonly method: string;
  /** This field is the full URL. */
  readonly url: string;
}

/**
 * This function sends one HTTP exchange in a CLIENT span, and it records the time of the exchange.
 * The caller sends the exchange with its own client. A status from 400 is an error of the span, and not an error of the call.
 *
 * @param target - The method and the URL of the exchange
 * @param send - The function that sends the exchange
 * @returns The reply of `send`. An error of `send` goes on.
 */
export async function tracedExchange<Reply extends { readonly status: number }>(target: ExchangeTarget, send: () => Promise<Reply>): Promise<Reply> {
  const url = new URL(target.url);
  const attributes: Attributes = {
    [ATTR_HTTP_REQUEST_METHOD]: target.method,
    [ATTR_SERVER_ADDRESS]: url.hostname.replace(/^\[|\]$/g, ""),
    [ATTR_SERVER_PORT]: Number(url.port === "" ? (url.protocol === "https:" ? 443 : 80) : url.port),
  };
  const start = performance.now();
  const record = (more: Attributes): void => histogram().record((performance.now() - start) / 1000, { ...attributes, ...more });
  let reply: Reply | undefined;
  try {
    await tracedFetch(
      target.url,
      { method: target.method },
      {
        tracer: trace.getTracer(METER_NAME),
        propagateTo: [],
        fetch: async () => {
          reply = await send();
          // `Response` takes only a status from 200 to 599. A status out of that range does not make the exchange fail.
          return new Response(null, { status: reply.status >= 200 && reply.status <= 599 ? reply.status : 200 });
        },
      },
    );
  } catch (error) {
    record({ [ATTR_ERROR_TYPE]: error instanceof Error && error.name !== "" ? error.name : ERROR_TYPE_VALUE_OTHER });
    throw error;
  }
  const { status } = reply as Reply;
  record({ [ATTR_HTTP_RESPONSE_STATUS_CODE]: status, ...(status >= 400 ? { [ATTR_ERROR_TYPE]: String(status) } : {}) });
  return reply as Reply;
}
