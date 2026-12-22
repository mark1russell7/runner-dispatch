/**
 * This module is a fake REST API of GitHub with GitHub Apps, for the tests. The program does not import this module.
 * It examines each JWT with the public key of the App, and it gives tokens that end.
 */
import { createHash, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import type { GitHubAnswer, GitHubRequest } from "@mark1russell7/runner-dispatch/github";
import type { RestExchange, RestReply } from "@procedures/gh";

/** This constant is the wall time at the start of the fake, in milliseconds of the Unix epoch. */
export const EPOCH: number = Date.UTC(2026, 0, 5, 12, 0, 0);

/** This constant is the life of a token, in milliseconds. */
export const TOKEN_LIFE_MS = 3_600_000;

/** This function makes a new key pair of an App. The private key is only in the memory of the test. */
export function appKeys(): { readonly pem: string; readonly privateKey: KeyObject; readonly publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), privateKey, publicKey };
}

/** This record is one installation of the fake. */
export interface FakeInstallation {
  readonly app: number;
  readonly installation: number;
  /** This field is the account that has the installation. */
  readonly owner: string;
  readonly publicKey: KeyObject;
  readonly permissions: Readonly<Record<string, string>>;
  readonly suspended?: boolean;
}

/** This record has the options of the fake. */
export interface FakeAppOptions {
  readonly installations: readonly FakeInstallation[];
  /** This function gives the wall time. */
  readonly wall: () => number;
  /** This function answers each request with a token. */
  readonly answer: (request: GitHubRequest) => Promise<GitHubAnswer> | GitHubAnswer;
  /** This field is `true` when the token is a part of each `ETag`. */
  readonly tokenInEtag?: boolean;
  /** This function can answer a request for a token in place of the fake. It gives `null` for the usual answer. */
  readonly grant?: (count: number, signal: AbortSignal) => Promise<RestReply> | RestReply | null;
}

/** This record is one exchange that the fake got. */
export interface FakeExchange {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  /** This field is the credential of the exchange, with no `Bearer`. */
  readonly credential: string;
}

/** This function gives the payload of a JWT that the key signed, or `null`. */
function payloadOf(jwt: string, publicKey: KeyObject): Readonly<Record<string, unknown>> | null {
  const [head = "", body = "", signature = ""] = jwt.split(".");
  if (!verify("sha256", Buffer.from(`${head}.${body}`), publicKey, Buffer.from(signature, "base64url"))) return null;
  const header = JSON.parse(Buffer.from(head, "base64url").toString()) as { alg?: unknown };
  return header.alg === "RS256" ? (JSON.parse(Buffer.from(body, "base64url").toString()) as Readonly<Record<string, unknown>>) : null;
}

/** This record is the fake. */
export interface FakeAppServer {
  /** This list has each exchange, in the order of the answers. */
  readonly sent: readonly FakeExchange[];
  /** This record counts the requests for a token: all of them, the open ones, and the most that were open at one time. */
  readonly state: { readonly grants: number; readonly open: number; readonly mostOpen: number };
  /** This function ends each token that the fake gave, as a revoke does. */
  readonly revoke: () => void;
  readonly transport: (exchange: RestExchange, signal: AbortSignal) => Promise<RestReply>;
}

/** This function makes the fake. */
export function fakeAppServer(options: FakeAppOptions): FakeAppServer {
  const { installations, wall } = options;
  const sent: FakeExchange[] = [];
  const tokens = new Map<string, { readonly installation: FakeInstallation; readonly end: number }>();
  const state = { grants: 0, open: 0, mostOpen: 0 };
  const left = new Map(installations.map((each) => [each.installation, 5000]));

  const signedIn = (credential: string, each: FakeInstallation): boolean => {
    const payload = payloadOf(credential, each.publicKey);
    const now = Math.floor(wall() / 1000);
    const { iat, exp, iss } = payload ?? {};
    return iss === each.app && typeof iat === "number" && iat <= now && typeof exp === "number" && exp > now && exp <= now + 600;
  };
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}): RestReply => ({ status, body, headers: { Date: new Date(wall()).toUTCString(), ...headers } });

  const appCall = async (method: string, path: string, credential: string, signal: AbortSignal): Promise<RestReply> => {
    const known = installations.filter((each) => signedIn(credential, each));
    if (known.length === 0) return reply(401, { message: "A JSON web token could not be decoded" });
    const id = Number(/^\/app\/installations\/(\d+)/.exec(path)?.[1]);
    const each = known.find(({ installation }) => installation === id);
    if (each === undefined) return reply(404, { message: "Not Found" });
    const suspended_at = each.suspended === true ? new Date(EPOCH).toISOString() : null;
    if (method === "GET") {
      return reply(200, { id, app_id: each.app, account: { login: each.owner }, permissions: each.permissions, repository_selection: "selected", suspended_at });
    }
    state.grants += 1;
    const other = options.grant?.(state.grants, signal) ?? null;
    if (other !== null) return await other;
    if (each.suspended === true) return reply(403, { message: "This installation has been suspended" });
    const token = `ghs_${createHash("sha256").update(`${String(id)} ${String(state.grants)}`).digest("hex")}`;
    const end = Math.floor((wall() + TOKEN_LIFE_MS) / 1000) * 1000;
    tokens.set(token, { installation: each, end });
    return reply(201, { token, expires_at: new Date(end).toISOString().replace(".000Z", "Z"), permissions: each.permissions, repository_selection: "selected" });
  };

  const tokenCall = async (exchange: RestExchange, url: URL, credential: string): Promise<RestReply> => {
    const held = tokens.get(credential);
    if (held === undefined || wall() >= held.end) return reply(401, { message: "Bad credentials" });
    const { installation, owner } = held.installation;
    if (url.pathname.split("/")[2] !== owner) return reply(404, { message: "Not Found" });
    const { status, body } = await options.answer({ method: exchange.method as GitHubRequest["method"], path: url.pathname, query: Object.fromEntries(url.searchParams), body: exchange.body ?? null });
    const etag = `W/"${createHash("sha256").update(JSON.stringify(body)).update(options.tokenInEtag === true ? credential : "").digest("hex")}"`;
    const same = exchange.method === "GET" && exchange.headers["if-none-match"] === etag;
    if (!same) left.set(installation, (left.get(installation) ?? 0) - 1);
    const headers = { ETag: etag, "X-RateLimit-Remaining": String(left.get(installation)), "X-RateLimit-Resource": "core" };
    return same ? reply(304, null, headers) : reply(status, body, headers);
  };

  return {
    sent,
    state,
    revoke: (): void => tokens.clear(),
    transport: async (exchange: RestExchange, signal: AbortSignal): Promise<RestReply> => {
      const url = new URL(exchange.url);
      const credential = (exchange.headers["authorization"] ?? "").replace(/^Bearer /, "");
      const forApp = url.pathname.startsWith("/app/");
      if (forApp && exchange.method === "POST") {
        state.open += 1;
        state.mostOpen = Math.max(state.mostOpen, state.open);
      }
      try {
        // One turn of the event loop: requests at one time are then open at one time.
        await new Promise((resolve) => setImmediate(resolve));
        const answer = await (forApp ? appCall(exchange.method, url.pathname, credential, signal) : tokenCall(exchange, url, credential));
        sent.push({ method: exchange.method, path: url.pathname, status: answer.status, credential });
        return answer;
      } finally {
        if (forApp && exchange.method === "POST") state.open -= 1;
      }
    },
  };
}
