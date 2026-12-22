/**
 * The command line of the dispatcher: `runner-dispatch <program.json> [--check | --round]`.
 *
 * The command reads the document of a program and its tokens, and it makes the ports of Node.js.
 * These are the REST client of `@procedures/gh` for GitHub and the transport of `src/transport.ts` for Proxmox VE.
 * The other ports are the store of the folders of `src/folders.ts` and the stop file.
 * Each log line goes to stdout as one line of JSON. Each problem goes to stderr. Each line goes through `redactSecrets`
 * of `@mark1russell7/text/redact` with the tokens, thus no output has a token.
 *
 * A token can also come from a file: the variable `<NAME>_FILE` gives the path of the file, for example a credential
 * of systemd (`LoadCredential=`).
 */
import type { KeyObject } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { redactSecrets } from "@mark1russell7/text/redact";
import { createRestClient, httpTransport, RestRateError, type RestClientOptions, type RestTransport } from "@procedures/gh";
import { nodeProcess, realClock } from "@mark1russell7/service";
import { tokenStore } from "polite-crawler/api";
import { appJwt, checkApp, grantInstallationToken, readAppKey, withInstallationToken, type GitHubApp } from "./app-credential.ts";
import { nodeFolderStore } from "./folders.ts";
import { appCredential, countedExchange, countHeld, installationCredential, TOKEN_CREDENTIAL, watchWaits, type GitHubWait } from "./github-calls.ts";
import { hiddenTexts, withoutSecret } from "./hidden.ts";
import { tracedExchange } from "./http-span.ts";
import { round, ROUND_PASSES } from "./index.ts";
import { KeyFileError, readKeyFile } from "./key-file.ts";
import {
  appProblems,
  GROUP_CHECK_TIMEOUT_MS,
  needsGitHubToken,
  parseProgram,
  prepareProgram,
  privilegeProblems,
  readSecrets,
  runProgram,
  SECRET_VARIABLES,
  type AppGitHub,
  type AppGitHubOptions,
  type LogLine,
  type ProgramPorts,
  type Result,
  type SecretNeeds,
} from "./program.ts";
import { proxmoxTransport } from "./transport.ts";

/** This constant is the suffix of the variable that gives the path of the file of a token. */
export const FILE_SUFFIX = "_FILE";

/** This constant is the `user-agent` header of each request to GitHub. */
export const USER_AGENT = "runner-dispatch";

/**
 * This text is the token of a client whose transport adds the token of an installation. It goes to no server:
 * `withInstallationToken` replaces the header of each exchange.
 */
const NO_TOKEN = "installation";

/** This text tells how to use the command. */
export const USAGE: string = [
  "Usage: runner-dispatch <program.json> [--check | --round]",
  "",
  "  <program.json>  The document dispatcher-program/1 of the program",
  "  --check         Prepare the program, compare the permissions of each App and the privileges of the token of Proxmox VE,",
  "                  and stop before the first pass",
  `  --round         Do passes until a pass is settled, at most ${ROUND_PASSES}, then stop`,
  "  -h, --help      This text",
  "",
  `The tokens come from the variables ${SECRET_VARIABLES.github} and ${SECRET_VARIABLES.proxmox}.`,
  `A variable with the suffix ${FILE_SUFFIX} gives the path of a file with the token, for example ${SECRET_VARIABLES.github}${FILE_SUFFIX}.`,
  "A program whose owners each have an App in github.apps needs no token of GitHub. Only the owner of its key file has access to the file.",
  "A program with the folder provider needs no token of Proxmox VE.",
  `A program with the field push also needs the topic of ntfy in ${SECRET_VARIABLES.ntfy}.`,
  "With OTEL_EXPORTER_OTLP_ENDPOINT, the service sends its spans, metrics and log records over OTLP.",
  "Each log line goes to stdout as one line of JSON. Problems go to stderr. No output has a token.",
  "Exit codes: 0 a stop with no error, a check with no problem or a settled round, 1 a problem, 2 a bad command,",
  "3 a round with no settled pass.",
].join("\n");

/** This type tells how the command operates a program: as a service, a check with no pass, or one round of passes. */
export type RunMode = "service" | "check" | "round";

/** This record is a command: a run of a program, the help, or a bad command with its problem. */
export type Command =
  | { readonly kind: "run"; readonly path: string; readonly mode: RunMode }
  | { readonly kind: "help" }
  | { readonly kind: "usage"; readonly problem: string };

/**
 * This function reads the arguments of the command. The help comes first: with `-h` or `--help`, the other arguments
 * are not examined.
 *
 * @param args - The arguments after the name of the command
 * @returns The command
 */
export function parseCommand(args: readonly string[]): Command {
  if (args.includes("-h") || args.includes("--help")) return { kind: "help" };
  let path: string | null = null;
  let mode: RunMode = "service";
  for (const arg of args) {
    if (arg === "--check" || arg === "--round") {
      const next: RunMode = arg === "--check" ? "check" : "round";
      if (mode === next) return { kind: "usage", problem: `The option ${arg} is in the command two times.` };
      if (mode !== "service") return { kind: "usage", problem: "The command takes the option --check or the option --round, not the two." };
      mode = next;
    } else if (arg.startsWith("-")) {
      return { kind: "usage", problem: `The option ${arg} is not an option of the command.` };
    } else if (path === null) {
      path = arg;
    } else {
      return { kind: "usage", problem: "The command takes one path of a program." };
    }
  }
  return path === null ? { kind: "usage", problem: "The command has no path of a program." } : { kind: "run", path, mode };
}

/** This record has the parts of Node.js that the command uses: the environment, the program file and the two outputs. */
export interface CliIo {
  /** This field is the environment of the process. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** This function reads a text file. */
  readText(path: string): Promise<string>;
  /** This function writes one line to stdout. */
  out(line: string): void;
  /** This function writes one line to stderr. */
  err(line: string): void;
}

/** This function gives the parts of Node.js for the command. */
export function nodeIo(): CliIo {
  return {
    env: process.env,
    readText: (path) => readFile(path, "utf8"),
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  };
}

/**
 * This function makes the GitHub API of the dispatcher on the REST client of `@procedures/gh`. The client adds the
 * token, sends a conditional request for a stored answer, and keeps the limits of the rate of GitHub.
 * Each exchange has a CLIENT span and a time in `http.client.request.duration`, with no header and no body.
 * Each call counts in the metrics of `src/github-calls.ts` by its name and its answer.
 *
 * @param options - The options of the REST client
 * @param onWait - The function that gets each wait for the rate of GitHub, one time
 * @param credential - The name of the credential in the metrics
 * @param around - The function that adds a credential to the transport. It is around the count and the span, thus each exchange has its own.
 * @returns The GitHub API
 */
export function restGitHubApi(
  options: RestClientOptions,
  onWait: (wait: GitHubWait) => void = () => {},
  credential: string = TOKEN_CREDENTIAL,
  around: (send: RestTransport) => RestTransport = (send) => send,
): GitHubApi<AbortSignal> {
  const wire = options.transport ?? httpTransport;
  /** This transport removes the credential of an exchange from an error, before a span or the core gets the error. */
  const transport: RestTransport = async (exchange, signal) => {
    try {
      return await wire(exchange, signal);
    } catch (error) {
      throw withoutSecret(error, (exchange.headers["authorization"] ?? "").replace(/^Bearer /, ""));
    }
  };
  const clock = options.clock ?? realClock;
  const client = createRestClient({
    ...options,
    transport: around((exchange, signal) => countedExchange(exchange, () => tracedExchange(exchange, () => transport(exchange, signal)), credential)),
  });
  const watch = watchWaits(() => clock.now(), onWait, credential);
  return {
    async request(request, signal) {
      try {
        const answer = await client.request({ method: request.method, path: request.path, query: request.query, body: request.body }, signal);
        return { status: answer.status, body: answer.body };
      } catch (error) {
        if (error instanceof RestRateError) countHeld(request.method, request.path, "status" in request.query, credential);
        throw error;
      } finally {
        const { blockedForMs, remaining, rateRefusals } = client.state();
        watch({ waitMs: Math.ceil(blockedForMs), remaining, refusals: rateRefusals });
      }
    },
  };
}

/**
 * This function makes the GitHub API of one App. It has two REST clients, because an App and its installation have different limits.
 * The first client has the JWT of the App, only to get a token. The second client has the token of the installation.
 * The second client keeps its stored answers when the token changes.
 *
 * @param options - The App, its key, and the functions that get each wait and each secret
 * @param rest - The transport and the clock of a test
 * @returns The GitHub API of the App and its check
 */
export function appGitHubApi({ url, app, key, wall, onWait, onSecret }: AppGitHubOptions, rest: Pick<RestClientOptions, "transport" | "clock"> = {}): AppGitHub {
  const shared = { ...rest, baseUrl: url, userAgent: USER_AGENT };
  const appName = appCredential(app.app);
  const installationName = installationCredential(app.installation);
  const jwt = (): string => {
    const text = appJwt(app.app, key, wall());
    onSecret(text);
    return text;
  };
  const appApi = restGitHubApi({ ...shared, token: jwt, cacheEntries: 0 }, (wait) => onWait(wait, appName), appName);
  const tokens = tokenStore(async (signal: AbortSignal | undefined) => {
    const grant = await grantInstallationToken(appApi, app, wall, signal ?? AbortSignal.timeout(GROUP_CHECK_TIMEOUT_MS));
    onSecret(grant.token);
    return grant;
  }, wall);
  return {
    api: restGitHubApi({ ...shared, token: NO_TOKEN }, (wait) => onWait(wait, installationName), installationName, (send) => withInstallationToken(tokens, send)),
    check: (needed, signal) => checkApp(appApi, tokens, app, needed, signal),
  };
}

/** This function tells if an error of a file tells that the file is not there. */
const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * This function tells if a file is there. A file that is not there gives `false`. Each other error goes to the caller.
 * Thus a stop file that the process cannot examine makes the pass fail, and the stop switch does not change.
 *
 * @param path - The path of the file
 * @returns `true` when the file is there
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * This function reads the text of the first list. A file that is not there gives `null`. Each other error goes to the caller,
 * and the report of the pass then tells it.
 *
 * @param path - The path of the file
 * @param signal - The signal of the pass
 * @returns The text, or `null`
 */
export async function readFirstList(path: string, signal: AbortSignal): Promise<string | null> {
  try {
    return await readFile(path, { encoding: "utf8", signal });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * This function gives the ports of a program on Node.js. A test gives its own ports in `over`.
 *
 * @param write - The function that writes one line of the log
 * @param over - The ports that replace the ports of Node.js
 * @param env - The environment of the process. Its variable `CREDENTIALS_DIRECTORY` is the folder of the credentials of systemd.
 * @returns The ports
 */
export function nodePorts(write: (line: string) => void, over: Partial<ProgramPorts> = {}, env: Readonly<Record<string, string | undefined>> = process.env): ProgramPorts {
  return {
    github: ({ url, token, onWait }) => restGitHubApi({ token, baseUrl: url, userAgent: USER_AGENT }, onWait),
    githubApp: (options) => appGitHubApi(options),
    appKey: (path) => readKeyFile(path, env["CREDENTIALS_DIRECTORY"]),
    proxmox: proxmoxTransport,
    folders: (root) => nodeFolderStore(root),
    exists: fileExists,
    firstList: readFirstList,
    slotGrant: (path, signal) => readFile(path, { encoding: "utf8", signal }),
    log: (line: LogLine) => write(JSON.stringify(line)),
    ...over,
  };
}

/** This function gives the texts of the tokens in the environment: each value, and the secret part of a token of Proxmox VE. */
const tokensOf = (env: Readonly<Record<string, string | undefined>>): string[] =>
  Object.values(SECRET_VARIABLES).flatMap((name) => {
    const value = env[name];
    if (value === undefined || value === "") return [];
    const split = value.indexOf("=");
    return split > 0 && split < value.length - 1 ? [value, value.slice(split + 1)] : [value];
  });

/**
 * This function reads the token of each variable with the suffix `FILE_SUFFIX` from its file, and gives the environment
 * with the tokens. It removes one line break at the end of a file. A problem names the variable and the path, and it has
 * no text of the file. The function does not read a file for a token that the program does not need.
 *
 * @param env - The environment of the process
 * @param readText - The function that reads a text file
 * @param needs - The tokens that the program needs
 * @returns The environment with the tokens, or each problem
 */
export async function readSecretFiles(
  env: Readonly<Record<string, string | undefined>>,
  readText: (path: string) => Promise<string>,
  needs: SecretNeeds,
): Promise<{ readonly ok: true; readonly env: Readonly<Record<string, string | undefined>> } | { readonly ok: false; readonly problems: readonly string[] }> {
  const result: Record<string, string | undefined> = { ...env };
  const problems: string[] = [];
  const names = [
    ...(needs.github === false ? [] : [SECRET_VARIABLES.github]),
    ...(needs.proxmox ? [SECRET_VARIABLES.proxmox] : []),
    ...(needs.ntfy === true ? [SECRET_VARIABLES.ntfy] : []),
    ...(needs.slots === true ? [SECRET_VARIABLES.slots] : []),
  ];
  for (const name of names) {
    const path = env[`${name}${FILE_SUFFIX}`];
    if (path === undefined || path === "") continue;
    if (env[name] !== undefined && env[name] !== "") {
      problems.push(`The variables ${name} and ${name}${FILE_SUFFIX} are both set. Give one of the two.`);
      continue;
    }
    try {
      result[name] = (await readText(path)).replace(/\r?\n$/, "");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      problems.push(`The command cannot read the file of the variable ${name}${FILE_SUFFIX} at ${path}${typeof code === "string" ? ` (${code})` : ""}.`);
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, env: result };
}

/**
 * This function reads the private key of each App of a program. A problem names the App and the path, and it has no text of the file.
 *
 * @param apps - The Apps of the program
 * @param readKey - The function that reads the text of a key file
 * @returns The keys by the path of the file, or each problem
 */
export async function readAppKeys(apps: readonly GitHubApp[], readKey: (path: string) => Promise<string>): Promise<Result<ReadonlyMap<string, KeyObject>>> {
  const keys = new Map<string, KeyObject>();
  const problems: string[] = [];
  for (const { app, key: path } of apps) {
    if (keys.has(path)) continue;
    const what = `the key file of the App ${String(app)} at ${path}`;
    try {
      const key = readAppKey(await readKey(path));
      if (key === null) problems.push(`The text of ${what} is not an RSA private key in PEM form with no passphrase.`);
      else keys.set(path, key);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      problems.push(`The command cannot use ${what}${error instanceof KeyFileError ? `. ${error.message}` : `${typeof code === "string" ? ` (${code})` : ""}.`}`);
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: keys };
}

/** This function gives the text of an error for a problem. */
const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** This constant is the exit code of a round that ends with no settled pass. */
export const ROUND_UNSETTLED = 3;

/** This function tells if a document has a field. Thus the command reads the secret of a field only for a document with it. */
const namesField = (value: unknown, field: string): boolean => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const found = (value as Readonly<Record<string, unknown>>)[field];
  return found !== undefined && found !== null;
};

/**
 * This function is the command. It reads the program and its tokens, and it prepares the program.
 *
 * - With `--check`, it compares the permissions of each App and the privileges of the token of Proxmox VE with the program.
 *   It stops after the preparation.
 * - With `--round`, it does passes until a pass is settled, at most `ROUND_PASSES`. A signal SIGINT or SIGTERM stops the round.
 * - Else it starts the service, and it waits for its exit.
 *
 * @param args - The arguments after the name of the command
 * @param io - The environment, the program file and the two outputs
 * @param over - The ports that replace the ports of Node.js, for a test
 * @returns The exit code. The code 0 is a stop with no error, a check with no problem or a settled round.
 * The code 1 is a problem, 2 is a bad command, and `ROUND_UNSETTLED` is a round with no settled pass.
 */
export async function main(args: readonly string[], io: CliIo, over: Partial<ProgramPorts> = {}): Promise<number> {
  let hidden = hiddenTexts(tokensOf(io.env));
  const out = (line: string): void => io.out(redactSecrets(line, hidden.list()));
  const err = (line: string): void => io.err(redactSecrets(line, hidden.list()));
  const command = parseCommand(args);
  if (command.kind === "help") {
    out(USAGE);
    return 0;
  }
  if (command.kind === "usage") {
    err(command.problem);
    err(USAGE);
    return 2;
  }
  let text: string;
  try {
    text = await io.readText(command.path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    err(`The command cannot read the program file ${command.path}${typeof code === "string" ? ` (${code})` : ""}.`);
    return 1;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    err(`The program file ${command.path} is not JSON.`);
    return 1;
  }
  const program = parseProgram(value);
  const needs = {
    // A bad document with Apps gets no problem of the token: the program cannot tell yet if it needs the token.
    github: program.ok ? needsGitHubToken(program.value) : !namesField((value as { readonly github?: unknown } | null)?.github, "apps"),
    proxmox: namesField(value, "proxmox"),
    ntfy: namesField(value, "push"),
    slots: namesField((value as { readonly slots?: unknown } | null)?.slots, "lease"),
  };
  const files = await readSecretFiles(io.env, io.readText, needs);
  if (!files.ok) {
    for (const problem of files.problems) err(problem);
    return 1;
  }
  hidden = hiddenTexts(tokensOf(files.env));
  const secrets = readSecrets(files.env, needs);
  if (!program.ok || !secrets.ok) {
    for (const problem of [...(program.ok ? [] : program.problems), ...(secrets.ok ? [] : secrets.problems)]) err(problem);
    return 1;
  }
  const ports = { ...nodePorts(out, over, io.env), secret: (text: string) => hidden.add(text) };
  const { apps } = program.value.github;
  const keys = await readAppKeys(apps, ports.appKey);
  if (!keys.ok) {
    for (const problem of keys.problems) err(problem);
    return 1;
  }
  const all = { ...secrets.value, appKeys: keys.value };
  try {
    if (command.mode === "check") {
      // The check of the runner group needs the permissions of the App. Thus the missing permissions come first.
      const missing = await appProblems(program.value, all, ports);
      if (missing.length > 0) {
        for (const problem of missing) err(problem);
        return 1;
      }
    }
    const prepared = await prepareProgram(program.value, all, ports);
    if (!prepared.ok) {
      for (const problem of prepared.problems) err(problem);
      return 1;
    }
    if (command.mode === "check") {
      const missing = await privilegeProblems(program.value, all, ports);
      if (missing.length > 0) {
        for (const problem of missing) err(problem);
        return 1;
      }
      out(JSON.stringify({ event: "checked" }));
      return 0;
    }
    if (command.mode === "round") {
      const stop = new AbortController();
      const host = ports.process ?? nodeProcess;
      const offs = (["SIGINT", "SIGTERM"] as const).map((trigger) => host.on(trigger, () => stop.abort()));
      try {
        const result = await round({ ...prepared.value.parts, passes: ROUND_PASSES, sleep: program.value.loop.sleep }, stop.signal);
        await prepared.value.pushes();
        ports.log({ event: "round", result });
        return result.end === "bound" ? ROUND_UNSETTLED : 0;
      } finally {
        for (const off of offs) off();
      }
    }
    const life = await runProgram(prepared.value, ports, io.env);
    return await life.done;
  } catch (error) {
    err(textOf(error));
    return 1;
  }
}
