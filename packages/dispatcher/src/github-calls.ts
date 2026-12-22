/**
 * The calls to the REST API of GitHub as data: the name of each call, its answer, and the wait after a refusal for the rate.
 *
 * The REST client of `@procedures/gh` sends the conditional requests and holds the limits of the rate. This module only observes it:
 *
 * - The counter `GITHUB_METRICS.calls` counts each call by its name and by its answer. An answer 304 does not count against the primary limit.
 * - The gauge `GITHUB_METRICS.remaining` has the calls that the token still has, as the last answer of GitHub tells it.
 * - The gauge `GITHUB_METRICS.wait` has the time until the client sends again.
 *
 * Each metric names its credential: the token of the environment, an installation of a GitHub App or the App. Each has its own limit.
 * No metric has the name of a repository or the id of a run.
 */
import { isRateRefusal, type RestExchange, type RestReply } from "@procedures/gh";
import { metrics, type Counter, type Gauge } from "@opentelemetry/api";
import { METER_NAME } from "./telemetry.ts";

/** This constant has the names of the metrics of the calls to GitHub. */
export const GITHUB_METRICS: Readonly<Record<"calls" | "remaining" | "wait", string>> = Object.freeze({
  calls: "runner_dispatch.github.calls",
  remaining: "runner_dispatch.github.remaining",
  wait: "runner_dispatch.github.wait",
});

/** This constant has the names of the attributes of the metrics of the calls to GitHub. */
export const GITHUB_ATTRIBUTES: Readonly<Record<"call" | "answer" | "resource" | "credential", string>> = Object.freeze({
  call: "runner_dispatch.github.call",
  answer: "runner_dispatch.github.answer",
  resource: "runner_dispatch.github.resource",
  credential: "runner_dispatch.github.credential",
});

/** This constant is the name of the token of the environment, for the attribute of the credential. */
export const TOKEN_CREDENTIAL = "token";

/** This function names an installation of a GitHub App, for the attribute of the credential. */
export const installationCredential = (installation: number): string => `installation:${String(installation)}`;

/** This function names a GitHub App, for the attribute of the credential. An App signs in with its JWT, only to get the token of an installation. */
export const appCredential = (app: number): string => `app:${String(app)}`;

/**
 * This type names the answer to a call.
 *
 * - `ok` is a full answer. It counts against the primary limit.
 * - `not-modified` is an answer 304. The client gives the stored answer.
 * - `refused` is a refusal of GitHub for the rate.
 * - `held` is a call that the client did not send, because a wait for the rate was too long.
 * - `error` is each other status, and a call with no answer.
 */
export type GitHubCallAnswer = "ok" | "not-modified" | "refused" | "held" | "error";

/** This list has the method, the pattern of the path and the name of each call of the dispatcher. */
const CALLS: readonly (readonly [method: string, path: RegExp, name: string])[] = [
  ["GET", /\/actions\/runs$/, "runs"],
  ["GET", /\/actions\/runs\/\d+$/, "run"],
  ["GET", /\/actions\/runs\/\d+\/attempts\/\d+\/jobs$/, "jobs"],
  ["GET", /\/actions\/runners$/, "runners"],
  ["GET", /\/actions\/runner-groups\/\d+$/, "runner-group"],
  ["GET", /\/actions\/runner-groups\/\d+\/repositories$/, "runner-group-repositories"],
  ["POST", /\/actions\/runners\/generate-jitconfig$/, "register"],
  ["DELETE", /\/actions\/runners\/\d+$/, "remove"],
  ["GET", /\/app\/installations\/\d+$/, "installation"],
  ["POST", /\/app\/installations\/\d+\/access_tokens$/, "installation-token"],
];

/**
 * This function names a call to GitHub, for an attribute with few values. The list of runs with no status is `runs-newest`,
 * and a call that the dispatcher does not know is `other`.
 *
 * @param method - The method of the call
 * @param path - The path of the call, with or without the path of the base URL
 * @param status - `true` when the query of the call has a status
 * @returns The name of the call
 */
export function callName(method: string, path: string, status: boolean): string {
  const name = CALLS.find(([of, pattern]) => of === method && pattern.test(path))?.[2] ?? "other";
  return name === "runs" && !status ? "runs-newest" : name;
}

/**
 * This function gives a header of a reply, with no difference between small and capital letters. Two values of one
 * header become one text with a comma.
 *
 * @param reply - The reply
 * @param name - The name of the header, in small letters
 * @returns The value, or `null`
 */
export function headerOf(reply: RestReply, name: string): string | null {
  for (const [key, value] of Object.entries(reply.headers)) {
    if (key.toLowerCase() !== name) continue;
    return typeof value === "string" ? value : value.join(", ");
  }
  return null;
}

/** This record has the instruments of one meter provider. */
interface Instruments {
  readonly calls: Counter;
  readonly remaining: Gauge;
  readonly wait: Gauge;
}

// The check of the runner group sends its calls before `run()` sets the meter provider. Thus each meter provider has its own instruments.
const byProvider = new WeakMap<object, Instruments>();

const instruments = (): Instruments => {
  const provider = metrics.getMeterProvider();
  let found = byProvider.get(provider);
  if (found === undefined) {
    const meter = provider.getMeter(METER_NAME);
    found = {
      calls: meter.createCounter(GITHUB_METRICS.calls, { description: "The count of the calls to GitHub, by the name and the answer of the call.", unit: "{call}" }),
      remaining: meter.createGauge(GITHUB_METRICS.remaining, { description: "The count of the calls that the token still has, from the last answer.", unit: "{call}" }),
      wait: meter.createGauge(GITHUB_METRICS.wait, { description: "The time until the client sends a call again. It is 0 with no wait for the rate.", unit: "s" }),
    };
    byProvider.set(provider, found);
  }
  return found;
};

/** This function counts one call with its answer. */
const count = (call: string, answer: GitHubCallAnswer, credential: string): void =>
  instruments().calls.add(1, { [GITHUB_ATTRIBUTES.call]: call, [GITHUB_ATTRIBUTES.answer]: answer, [GITHUB_ATTRIBUTES.credential]: credential });

/** This function names the answer of a reply. */
function answerOf(reply: RestReply): GitHubCallAnswer {
  if (reply.status === 304) return "not-modified";
  if (isRateRefusal(reply)) return "refused";
  return reply.status >= 200 && reply.status < 300 ? "ok" : "error";
}

/**
 * This function sends one exchange with GitHub, and it records the answer and the calls that the token still has.
 *
 * @param exchange - The exchange
 * @param send - The function that sends the exchange
 * @param credential - The name of the credential of the exchange
 * @returns The reply of `send`. An error of `send` goes on.
 */
export async function countedExchange(exchange: RestExchange, send: () => Promise<RestReply>, credential: string = TOKEN_CREDENTIAL): Promise<RestReply> {
  const url = new URL(exchange.url);
  const call = callName(exchange.method, url.pathname, url.searchParams.has("status"));
  let reply: RestReply;
  try {
    reply = await send();
  } catch (error) {
    count(call, "error", credential);
    throw error;
  }
  count(call, answerOf(reply), credential);
  const remaining = headerOf(reply, "x-ratelimit-remaining");
  // GitHub counts some resources apart. The name of the resource tells which count the answer has.
  const resource = headerOf(reply, "x-ratelimit-resource") ?? "unknown";
  if (remaining !== null && /^\d{1,15}$/.test(remaining)) instruments().remaining.record(Number(remaining), { [GITHUB_ATTRIBUTES.resource]: resource, [GITHUB_ATTRIBUTES.credential]: credential });
  return reply;
}

/** This function counts a call that the client held back and did not send. */
export const countHeld = (method: string, path: string, status: boolean, credential: string = TOKEN_CREDENTIAL): void => count(callName(method, path, status), "held", credential);

/** This record is one wait for the rate of GitHub. The dispatcher sends no call to GitHub in this time. */
export interface GitHubWait {
  /** This field is the time until the client sends again, in milliseconds. */
  readonly waitMs: number;
  /** This field is the count of the calls that the token still has, or `null` when GitHub gave no count. */
  readonly remaining: number | null;
  /** This field is the count of the refusals for the rate from the start of the client. It is a counter: it only increases. */
  readonly refusals: number;
}

/**
 * This constant is the change of the end of a wait that makes a new record, in milliseconds. The header `date` has whole seconds.
 * Thus the refusals of some calls at one time give ends that differ by a small time.
 */
export const WAIT_CHANGE_MS = 5000;

/**
 * This function makes the watch of the waits of a client. The caller uses the watch after each call. The watch records the time
 * of the wait, and it gives each wait one time. A wait that becomes longer by more than `WAIT_CHANGE_MS` is a new record.
 *
 * @param now - The function that gives the monotonic time, in milliseconds
 * @param onWait - The function that gets each wait
 * @param credential - The name of the credential of the client
 * @returns The watch. Its argument is the wait at this time, with 0 for no wait.
 */
export function watchWaits(now: () => number, onWait: (wait: GitHubWait) => void, credential: string = TOKEN_CREDENTIAL): (wait: GitHubWait) => void {
  let told = Number.NEGATIVE_INFINITY;
  return (wait) => {
    instruments().wait.record(wait.waitMs / 1000, { [GITHUB_ATTRIBUTES.credential]: credential });
    if (wait.waitMs <= 0) return;
    const at = now();
    const end = at + wait.waitMs;
    if (told > at && end <= told + WAIT_CHANGE_MS) return;
    told = end;
    onWait(wait);
  };
}
