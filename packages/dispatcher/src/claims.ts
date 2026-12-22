/**
 * The claims of queued jobs over HTTP: the procedure `claims.take` of an arbiter, and the client of a dispatcher.
 *
 * The rule of the claims is `takeClaim` of the library. An arbiter hosts `claimsModule` with its own book.
 * The procedure writes, thus the read-only status host of a dispatcher does not serve it.
 */
import { takeClaim, type Claim, type ClaimAnswer, type ClaimRequest } from "@mark1russell7/runner-dispatch";
import { Client, defineProcedure, HttpTransport, ms, pathToMethod, tracingInterceptor, type AnyProcedure, type ProcedureModule } from "@procedures/client";
import * as z from "zod";

/** This constant is the path of the procedure that takes a claim. */
export const CLAIMS_PATH: readonly ["claims", "take"] = Object.freeze(["claims", "take"] as const);

/** This constant is the longest time of a request for a claim, in milliseconds. */
export const CLAIM_TIMEOUT_MS = 5_000;

const id = z.number().int().positive();
const name = z.string().min(1).max(200);
const requestSchema = z.object({ repository: name, jobId: id, holder: name, seconds: id }).strict();
const answerSchema = z.object({ granted: z.boolean(), holder: name, seconds: z.number().positive() }).strict();

/** This type is an arbiter: it gives each job id to one dispatcher at a time. */
export interface ClaimArbiter {
  /** This method takes or refuses one claim. It must keep the claim in its log before it gives the answer. */
  take(request: ClaimRequest): ClaimAnswer | Promise<ClaimAnswer>;
}

/**
 * This function makes an arbiter that keeps its book in memory. It is for tests and for a trial.
 * A new start of its process loses the claims. An arbiter of a real cluster keeps them in a log that stays.
 *
 * @param now - The clock, in milliseconds
 * @returns The arbiter
 */
export function memoryArbiter(now: () => number): ClaimArbiter {
  let book: readonly Claim[] = [];
  return {
    take(request) {
      const taken = takeClaim(book, request, now());
      ({ book } = taken);
      return taken.answer;
    },
  };
}

/**
 * This function makes the procedure module of an arbiter, with the procedure `claims.take`.
 *
 * @param arbiter - The arbiter
 * @returns The module
 */
export function claimsModule(arbiter: ClaimArbiter): ProcedureModule {
  const take = defineProcedure({
    path: [...CLAIMS_PATH],
    input: requestSchema,
    output: answerSchema,
    metadata: {
      title: "Take a claim",
      description: "This procedure gives the claim of one queued job to one dispatcher for a term. A dispatcher asks for it before it makes a machine. The same dispatcher can ask again.",
      tags: ["runner-dispatch", "claims"],
      effects: { reads: ["claims"], writes: ["claims"], idempotent: true, destructive: false },
    },
    handler: (request) => arbiter.take(request),
  }) as AnyProcedure;
  return { name: "claims", procedures: [take] };
}

/** This type sends one request for a claim to the arbiter at a base URL. */
export type ClaimCall = (url: string, request: ClaimRequest, signal: AbortSignal, timeout: number) => Promise<unknown>;

/**
 * This function asks an arbiter for a claim over HTTP, with one span for the call. The dispatcher examines the answer.
 *
 * @param url - The base URL of the host of the arbiter, for example `http://192.0.2.7:9470/api`
 * @param request - The request
 * @param signal - The signal of the pass
 * @param timeout - The time limit, in milliseconds
 * @returns The answer of the arbiter
 */
export const askArbiter: ClaimCall = (url, request, signal, timeout) => {
  const client = new Client({ transport: new HttpTransport({ baseUrl: url, timeout: ms(timeout) }) });
  return client.call<ClaimRequest, unknown>(pathToMethod([...CLAIMS_PATH]), request, { signal, interceptors: [tracingInterceptor({ onSpan: () => {} })] });
};
