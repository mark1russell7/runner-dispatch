/**
 * The credential of a GitHub App: the program signs in as an installation of the App, and GitHub gives the installation its own
 * limit of calls. Thus the other clients of a user do not use the calls of the dispatcher.
 *
 * - The program makes a JWT with the private key of the App. The JWT gets a token of the installation, which ends after one hour.
 * - `tokenStore` of `polite-crawler/api` holds the token. Requests at one time share one grant, and a new grant comes before the end.
 * - After an answer 401, the program drops the token, gets a new token and sends the request one more time.
 *
 * No error text of this module has the key, a JWT, a token or the body of an answer.
 */
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { foldName } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import type { RestTransport } from "@procedures/gh";
import { TOKEN_MARGIN_MS, type Grant, type Tokens } from "polite-crawler/api";
import { z } from "zod";
import type { Permission } from "./probe.ts";

/** This record is the installation of a GitHub App on one owner of repositories. It has no secret: `key` is only the path of the key. */
export interface GitHubApp {
  /** This field is the user or the organization that has the installation. */
  readonly owner: string;
  /** This field is the id of the App. */
  readonly app: number;
  /** This field is the id of the installation. */
  readonly installation: number;
  /** This field is the absolute path of the file with the private key of the App. */
  readonly key: string;
}

/**
 * This constant is the time of a JWT before its start, in seconds. The clock of the host can be fast by this time.
 */
export const JWT_BACK_S = 60;

/** This constant is the life of a JWT, in seconds. GitHub refuses a JWT whose end is more than 10 minutes after its own time. */
export const JWT_LIFE_S = 540;

/** This constant is the least size of the key of an App, in bits. GitHub makes keys of 2,048 bits. */
export const KEY_BITS_MIN = 2048;

/**
 * This function tells if a key can sign for an App: an RSA key of `KEY_BITS_MIN` bits or more.
 *
 * @param key - The type and the details of a key, as `node:crypto` gives them
 * @returns `true` for a key that is good for an App
 */
export function isAppKey(key: { readonly asymmetricKeyType?: string | undefined; readonly asymmetricKeyDetails?: { readonly modulusLength?: number | undefined } | undefined }): boolean {
  return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= KEY_BITS_MIN;
}

/**
 * This function reads the private key of an App. The result is an object of `node:crypto`, thus no print of it shows the key.
 *
 * @param pem - The text of the key file
 * @returns The key, or `null` for a text that is not an RSA private key in PEM form with no passphrase
 */
export function readAppKey(pem: string): KeyObject | null {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // The error of `node:crypto` tells nothing more about a text that is not a key.
    return null;
  }
  return isAppKey(key) ? key : null;
}

/** This function gives a JSON value as a part of a JWT. */
const part = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/**
 * This function makes the JWT of an App, with the algorithm RS256.
 *
 * @param app - The id of the App
 * @param key - The private key of the App
 * @param now - The wall time, in milliseconds of the Unix epoch
 * @returns The JWT
 */
export function appJwt(app: number, key: KeyObject, now: number): string {
  const seconds = Math.floor(now / 1000);
  const text = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: seconds - JWT_BACK_S, exp: seconds + JWT_LIFE_S, iss: app })}`;
  return `${text}.${sign("sha256", Buffer.from(text, "ascii"), key).toString("base64url")}`;
}

/** This function gives the end of the problem text of a status, with the usual cause. */
function causeOf(status: number): string {
  if (status === 401) return "The key is not a key of this App, or the clock of the host is wrong.";
  if (status === 404) return "The App has no such installation.";
  if (status === 403) return "The installation can be suspended, or GitHub refused the call for the rate.";
  return "Try again later.";
}

const refusal = (what: string, { app, installation }: GitHubApp, status: number): Error =>
  new Error(`GitHub did not give ${what} of the installation ${String(installation)} of the App ${String(app)}: status ${String(status)}. ${causeOf(status)}`);

const GRANT = z.object({ token: z.string().regex(/^[!-~]{8,4096}$/), expires_at: z.iso.datetime({ offset: true }) });

/**
 * This function gets a new token of an installation.
 *
 * @param api - The GitHub API with the JWT of the App
 * @param app - The App and its installation
 * @param wall - The function that gives the wall time, in milliseconds of the Unix epoch
 * @param signal - The signal that stops the call
 * @returns The token, and the time from which the program does not use it. That time is `TOKEN_MARGIN_MS` before the end of the token.
 * For a token with a short life, it is the middle of the life.
 * @throws Error when GitHub does not give a token. The text has the status, and no part of the body.
 */
export async function grantInstallationToken(api: GitHubApi<AbortSignal>, app: GitHubApp, wall: () => number, signal: AbortSignal): Promise<Grant> {
  const answer = await api.request({ method: "POST", path: `/app/installations/${String(app.installation)}/access_tokens`, query: {}, body: null }, signal);
  if (answer.status !== 201) throw refusal("a token", app, answer.status);
  const read = GRANT.safeParse(answer.body);
  if (!read.success) throw new Error(`The answer of GitHub has no valid token of the installation ${String(app.installation)} of the App ${String(app.app)}.`);
  const now = wall();
  const life = Date.parse(read.data.expires_at) - now;
  if (life <= 0) throw new Error(`The new token of the installation ${String(app.installation)} has its end before the time of the host. The clock of the host is wrong.`);
  return { token: read.data.token, until: now + (life > 2 * TOKEN_MARGIN_MS ? life - TOKEN_MARGIN_MS : life / 2) };
}

/**
 * This function makes a transport that sends each exchange with the token of an installation.
 *
 * After an answer 401, it drops the token, and it sends the exchange one more time with a new token. A second 401 goes to the caller.
 * The client of the transport does not see the first 401. Thus it keeps the stored answer and its `ETag`.
 *
 * @param tokens - The store of the token
 * @param send - The transport that sends the exchange
 * @returns The transport
 */
export function withInstallationToken(tokens: Tokens, send: RestTransport): RestTransport {
  return async (exchange, signal) => {
    const attempt = async () => {
      const token = await tokens.get(signal);
      return { token, reply: await send({ ...exchange, headers: { ...exchange.headers, authorization: `Bearer ${token}` } }, signal) };
    };
    const first = await attempt();
    if (first.reply.status !== 401) return first.reply;
    tokens.drop(first.token);
    return (await attempt()).reply;
  };
}

/** This function gives the owner of a path `/repos/<owner>/...` or `/orgs/<owner>/...`, or `null` for another path. */
const ownerOf = (path: string): string | null => /^\/(?:repos|orgs)\/([^/]+)(?:\/|$)/.exec(path)?.[1] ?? null;

/**
 * This function makes a GitHub API that sends each request with the credential of its owner. GitHub compares the names without case.
 *
 * @param apps - The GitHub API of each owner with an App
 * @param token - The GitHub API with the token of the environment, for each other owner. It is `null` for a program with no such token.
 * @returns The GitHub API
 */
export function routedGitHubApi(apps: ReadonlyMap<string, GitHubApi<AbortSignal>>, token: GitHubApi<AbortSignal> | null): GitHubApi<AbortSignal> {
  const byOwner = new Map([...apps].map(([owner, api]) => [foldName(owner), api]));
  return {
    async request(request, signal) {
      const owner = ownerOf(request.path);
      const api = (owner === null ? undefined : byOwner.get(foldName(owner))) ?? token;
      if (api === null) throw new Error(`The program has no credential for the request ${request.method} ${request.path}.`);
      return api.request(request, signal);
    },
  };
}

/**
 * This function gives the permissions of an installation that the dispatcher needs.
 *
 * @param organization - `true` for runners of an organization, `false` for runners of a repository
 * @returns The permissions, with the names of the REST API of GitHub
 */
export const neededPermissions = (organization: boolean): readonly Permission[] => [
  organization ? { name: "organization_self_hosted_runners", level: "write" } : { name: "administration", level: "write" },
  { name: "actions", level: "read" },
  { name: "metadata", level: "read" },
];

/** This list has the levels of a permission, from the lowest. */
const LEVELS: readonly string[] = ["read", "write", "admin"];

/** This record is the check of an App for one owner. It has no secret. */
export interface AppCheck {
  readonly owner: string;
  readonly app: number;
  readonly installation: number;
  /** This field is the account that has the installation, as GitHub names it. It is `null` when GitHub did not give the installation. */
  readonly account: string | null;
  /** This field is `all`, or `selected` for an installation with a list of repositories. It is `null` when GitHub did not tell it. */
  readonly repositories: string | null;
  /** This list has the permissions that the installation has. */
  readonly granted: readonly Permission[];
  /** This list has the permissions that the program needs and the installation does not have. */
  readonly missing: readonly Permission[];
  /** This field is `true` when the installation can do the work of the dispatcher. */
  readonly pass: boolean;
  readonly problems: readonly string[];
}

const INSTALLATION = z.object({
  account: z.object({ login: z.string() }).nullable(),
  permissions: z.record(z.string(), z.string()),
  repository_selection: z.string().optional(),
  suspended_at: z.string().nullish(),
});

/**
 * This function checks the installation of an App: its account, its permissions, and that it gets a token.
 *
 * @param api - The GitHub API with the JWT of the App
 * @param tokens - The store of the token of the installation
 * @param app - The App and its installation
 * @param needed - The permissions that the program needs
 * @param signal - The signal that stops the calls
 * @returns The check. An answer that is not sufficient is a problem of the check.
 * @throws Error when GitHub gives no answer
 */
export async function checkApp(api: GitHubApi<AbortSignal>, tokens: Tokens, app: GitHubApp, needed: readonly Permission[], signal: AbortSignal): Promise<AppCheck> {
  const ids = { owner: app.owner, app: app.app, installation: app.installation };
  const failed = (problem: string): AppCheck => ({ ...ids, account: null, repositories: null, granted: [], missing: needed, pass: false, problems: [problem] });
  const answer = await api.request({ method: "GET", path: `/app/installations/${String(app.installation)}`, query: {}, body: null }, signal);
  if (answer.status !== 200) return failed(refusal("the record", app, answer.status).message);
  const read = INSTALLATION.safeParse(answer.body);
  if (!read.success) return failed(`The answer of GitHub is not the record of the installation ${String(app.installation)}.`);
  const { account, permissions, repository_selection, suspended_at } = read.data;
  const granted = Object.entries(permissions).map(([name, level]) => ({ name, level }));
  const missing = needed.filter(({ name, level }) => LEVELS.indexOf(permissions[name] ?? "") < LEVELS.indexOf(level));
  const problems = missing.map(({ name, level }) => `The installation does not have the permission ${name}: ${level}.`);
  if (account === null || foldName(account.login) !== foldName(app.owner)) problems.push(`The installation is on the account ${account?.login ?? "unknown"}, not on ${app.owner}.`);
  if (suspended_at !== null && suspended_at !== undefined) problems.push("The installation is suspended.");
  else {
    try {
      await tokens.get(signal);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { ...ids, account: account?.login ?? null, repositories: repository_selection ?? null, granted, missing, pass: problems.length === 0, problems };
}
