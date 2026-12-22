/**
 * The claims of queued jobs: one arbiter gives each job id to one dispatcher at a time.
 *
 * Two dispatchers can serve one repository. Without a claim, the two can see one queued job at the same time, and each starts a machine for it.
 * With a claim, a dispatcher asks the arbiter before it makes a machine. The arbiter gives the job to the first dispatcher that asks.
 * A claim has a term. Thus a dispatcher that stops for ever does not hold a job for ever.
 */
import { longestLife, MACHINE_TIME_MAX, type MachineTimes } from "./lifecycle.ts";

/** This record asks the arbiter for the claim of one job. */
export interface ClaimRequest {
  /** This field is the repository of the job, as `owner/name`. */
  readonly repository: string;
  /** This field is the id of the job. No two jobs of the source have one id. */
  readonly jobId: number;
  /** This field is the prefix of the dispatcher that asks. */
  readonly holder: string;
  /** This field is the term of the claim, in seconds. */
  readonly seconds: number;
}

/** This record is the answer of the arbiter to one request. */
export interface ClaimAnswer {
  /** This field is `true` when the dispatcher that asked has the claim. */
  readonly granted: boolean;
  /** This field is the prefix of the dispatcher that has the claim. */
  readonly holder: string;
  /** This field is the time to the end of the claim, in seconds. */
  readonly seconds: number;
}

/** This record is one claim in the book of the arbiter. */
export interface Claim {
  /** This field is the repository of the job, as `owner/name`. */
  readonly repository: string;
  /** This field is the id of the job. */
  readonly jobId: number;
  /** This field is the prefix of the dispatcher that has the claim. */
  readonly holder: string;
  /** This field is the end of the claim, in milliseconds of the clock of the arbiter. */
  readonly until: number;
}

/**
 * This function gives the term that a dispatcher asks for, in seconds.
 *
 * The term is longer than the longest life of a machine with no job. After it, no machine of the claim can take the job.
 * The term counts this life two times, because a dispatcher that starts again gives an adopted machine its full times again.
 *
 * @param times - The times of a machine
 * @returns The term, in seconds
 */
export function claimSeconds(times: MachineTimes): number {
  const life = longestLife(times).withoutJob / 1000;
  return Math.min(MACHINE_TIME_MAX, Math.ceil(2 * (life + times.pass) + times.retryMax));
}

/**
 * This function is the rule of the arbiter. It has no effect: the arbiter keeps the new book before it sends the answer.
 *
 * - A job with no claim goes to the dispatcher that asks.
 * - The dispatcher that has the claim gets it again, with a new term. Thus a request can go two times.
 * - Each other dispatcher gets a refusal until the end of the term.
 *
 * @param book - The claims of the arbiter
 * @param request - The request
 * @param now - The time, in milliseconds of the clock of the arbiter
 * @returns The new book with no claim that ended, and the answer
 */
export function takeClaim(book: readonly Claim[], request: ClaimRequest, now: number): { readonly book: readonly Claim[]; readonly answer: ClaimAnswer } {
  const live = book.filter((each) => each.until > now);
  const held = live.find((each) => each.jobId === request.jobId);
  if (held !== undefined && held.holder !== request.holder) {
    return { book: live, answer: { granted: false, holder: held.holder, seconds: (held.until - now) / 1000 } };
  }
  const until = Math.max(held?.until ?? 0, now + request.seconds * 1000);
  const claim: Claim = { repository: request.repository, jobId: request.jobId, holder: request.holder, until };
  return { book: [...live.filter((each) => each !== held), claim], answer: { granted: true, holder: request.holder, seconds: (until - now) / 1000 } };
}

/**
 * This function examines the answer of an arbiter. A wrong answer gives no claim, thus the dispatcher makes no machine from it.
 *
 * @param value - The answer
 * @param request - The request of the answer
 * @returns The answer
 * @throws TypeError when the answer has a wrong shape, a grant to a different dispatcher, or a grant with a shorter term
 */
export function readClaimAnswer(value: unknown, request: ClaimRequest): ClaimAnswer {
  const { granted, holder, seconds } = (typeof value === "object" && value !== null ? value : {}) as Readonly<Record<string, unknown>>;
  if (typeof granted !== "boolean" || typeof holder !== "string" || holder === "" || typeof seconds !== "number" || !(seconds > 0) || seconds > MACHINE_TIME_MAX) {
    throw new TypeError("The answer of the arbiter is not a claim.");
  }
  if (granted !== (holder === request.holder)) throw new TypeError("The answer of the arbiter does not agree with its holder.");
  if (granted && seconds < request.seconds) throw new TypeError("The arbiter gave a shorter term than the dispatcher asked for.");
  return { granted, holder, seconds };
}

/**
 * This type tells what a request for a claim gave:
 *
 * - `granted`: the dispatcher has the claim.
 * - `refused`: a different dispatcher has the claim.
 * - `silent`: the arbiter gave no answer, or a wrong answer.
 */
export type ClaimOutcome = "granted" | "refused" | "silent";

/** This list has each outcome of a request for a claim. */
export const CLAIM_OUTCOMES: readonly ClaimOutcome[] = Object.freeze(["granted", "refused", "silent"]);

/** This record tells what one request for a claim gave in a pass. */
export interface ClaimAsk {
  /** This field is the id of the job. */
  readonly jobId: number;
  /** This field is the outcome of the request. */
  readonly outcome: ClaimOutcome;
  /** This field is the prefix of the dispatcher that has the claim. It is `null` for a silent arbiter. */
  readonly holder: string | null;
  /** This field is the time of the request, in milliseconds. */
  readonly ms: number;
}
