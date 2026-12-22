/** The credential of a GitHub App on the REST clients of the program, a fake clock and a fake GitHub that examines each JWT and each token. */
import { generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";
import type { GitHubAnswer, GitHubRequest } from "@mark1russell7/runner-dispatch/github";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { fakeClock } from "@mark1russell7/service/testing";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { RestReply } from "@procedures/gh";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appJwt, isAppKey, KEY_BITS_MIN, neededPermissions, readAppKey, routedGitHubApi, type GitHubApp } from "./app-credential.ts";
import { appKeys, EPOCH, fakeAppServer, TOKEN_LIFE_MS, type FakeAppOptions, type FakeInstallation } from "./app-fake.ts";
import { appGitHubApi } from "./cli.ts";
import { settle } from "./fixtures.ts";
import { GITHUB_ATTRIBUTES, GITHUB_METRICS, type GitHubWait } from "./github-calls.ts";

const start = () => captureTelemetry();
let capture: ReturnType<typeof start>;
const manager = new AsyncLocalStorageContextManager();
let unregister = (): void => {};
beforeEach(() => {
  context.setGlobalContextManager(manager.enable());
  capture = start();
  unregister = capture.register();
});
afterEach(async () => {
  unregister();
  manager.disable();
  context.disable();
  await capture.shutdown();
});

const never = new AbortController().signal;
const KEYS = appKeys();
const APP: GitHubApp = { owner: "octo", app: 12, installation: 34, key: "/keys/app.pem" };
const PERMISSIONS = { actions: "read", metadata: "read", administration: "write" };
const INSTALLATION: FakeInstallation = { app: 12, installation: 34, owner: "octo", publicKey: KEYS.publicKey, permissions: PERMISSIONS };
const RUNNERS: GitHubRequest = { method: "GET", path: "/repos/octo/app/actions/runners", query: { per_page: "100" }, body: null };

/** This function makes the client of the App on the fake, with a fake clock for the monotonic time and the wall time. */
const world = (over: Partial<FakeAppOptions> = {}, app: Partial<GitHubApp> = {}) => {
  const clock = fakeClock(0);
  const wall = (): number => EPOCH + clock.now();
  const body = { total_count: 0, runners: [] as unknown[] };
  const server = fakeAppServer({ installations: [INSTALLATION], wall, answer: () => ({ status: 200, body: structuredClone(body) }), ...over });
  const secrets: string[] = [];
  const waits: [GitHubWait, string][] = [];
  const client = appGitHubApi(
    { url: "https://api.github.com", app: { ...APP, ...app }, key: KEYS.privateKey, wall, onWait: (wait, credential) => waits.push([wait, credential]), onSecret: (text) => secrets.push(text) },
    { transport: server.transport, clock },
  );
  /** This function moves the clock until a promise has its end. A client waits one second between two requests that change data. */
  const drive = async <T>(promise: Promise<T>): Promise<T> => {
    let open = true;
    const ended = promise.finally(() => (open = false));
    ended.catch(() => {});
    for (let turns = 0; open && turns < 400; turns += 1) {
      await settle();
      if (turns % 20 === 19) await clock.advance(1000);
    }
    return ended;
  };
  return { clock, wall, body, server, secrets, waits, ...client, get: (signal: AbortSignal = never) => client.api.request(RUNNERS, signal), drive };
};

/** This function reads the calls and the calls that are left, one time. A second read gives only the new counts. */
const read = async (): Promise<Readonly<Record<"calls" | "remaining", Readonly<Record<string, unknown>>>>> => {
  const { resourceMetrics } = await capture.metricReader.collect();
  const all = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
  const points = (name: string, ...keys: readonly string[]): Record<string, unknown> =>
    Object.fromEntries((all.find((each) => each.descriptor.name === name)?.dataPoints ?? []).map((point) => [keys.map((key) => String(point.attributes[key])).join(" "), point.value]));
  return { calls: points(GITHUB_METRICS.calls, GITHUB_ATTRIBUTES.credential, GITHUB_ATTRIBUTES.call, GITHUB_ATTRIBUTES.answer), remaining: points(GITHUB_METRICS.remaining, GITHUB_ATTRIBUTES.credential) };
};

describe("the key and the JWT", () => {
  it("makes a JWT of RS256 whose times GitHub accepts", () => {
    const [head = "", body = ""] = appJwt(12, KEYS.privateKey, EPOCH + 999).split(".");
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(body, "base64url").toString())).toEqual({ iss: 12, iat: EPOCH / 1000 - 60, exp: EPOCH / 1000 + 540 });
  });

  it("reads an RSA key in the two PEM forms, and refuses each other text", () => {
    const pkcs8 = KEYS.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(readAppKey(KEYS.pem)?.equals(KEYS.privateKey)).toBe(true);
    expect(readAppKey(pkcs8)?.equals(KEYS.privateKey)).toBe(true);
    const curve = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const locked = KEYS.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "x" }).toString();
    const open = KEYS.publicKey.export({ type: "spki", format: "pem" }).toString();
    for (const text of ["", "not a key", curve, locked, open]) expect(readAppKey(text)).toBeNull();
  });

  it("refuses an RSA key below the least size, and a key with no size", () => {
    const rsa = (modulusLength?: number) => isAppKey({ asymmetricKeyType: "rsa", asymmetricKeyDetails: { modulusLength } });
    expect([KEY_BITS_MIN, 4096].map(rsa)).toEqual([true, true]);
    expect([1024, KEY_BITS_MIN - 1, undefined].map(rsa)).toEqual([false, false, false]);
    expect(isAppKey({ asymmetricKeyType: "rsa" })).toBe(false);
    expect(isAppKey({ asymmetricKeyType: "rsa-pss", asymmetricKeyDetails: { modulusLength: 4096 } })).toBe(false);
  });

  it("shows no part of the key when a program prints it", () => {
    const line = KEYS.pem.split("\n")[1] ?? "";
    expect(`${inspect(KEYS.privateKey, { depth: 9 })}${JSON.stringify(KEYS.privateKey)}`).not.toContain(line);
  });
});

describe("the token of an installation", () => {
  it("uses one token for its life, and renews it one minute before its end", async () => {
    const at = world();
    expect(await at.drive(at.get())).toEqual({ status: 200, body: at.body });
    await at.clock.advance(TOKEN_LIFE_MS - 60_000 - at.clock.now() - 1000);
    await at.get();
    expect(at.server.state.grants).toBe(1);
    await at.clock.advance(1000);
    await at.drive(at.get());
    expect(at.server.state.grants).toBe(2);
    // No call had an end with the status 401: the new token came before the end of the first one.
    expect(at.server.sent.map((each) => each.status)).toEqual([201, 200, 304, 201, 304]);
  });

  it("shares one grant between requests at one time", async () => {
    const at = world();
    const answers = await at.drive(Promise.all(Array.from({ length: 12 }, () => at.get())));
    expect(answers.map((each) => each.status)).toEqual(Array.from({ length: 12 }, () => 200));
    expect(at.server.state).toMatchObject({ grants: 1, mostOpen: 1 });
  });

  it("drops the token after a 401, gets one new token for each waiting request, and keeps the stored answers", async () => {
    const at = world();
    await at.drive(at.get());
    await at.clock.advance(5000);
    at.server.revoke();
    const answers = await at.drive(Promise.all([at.get(), at.get(), at.get()]));
    expect(answers).toEqual(Array.from({ length: 3 }, () => ({ status: 200, body: at.body })));
    expect(at.server.state.grants).toBe(2);
    const after = at.server.sent.slice(2).map((each) => each.status);
    expect(after.filter((each) => each === 401)).toHaveLength(3);
    expect(after.filter((each) => each === 304)).toHaveLength(3);
  });

  it("gives a second 401 to the caller, with one new grant for each request", async () => {
    const at = world({ answer: (): GitHubAnswer => ({ status: 401, body: { message: "Bad credentials" } }) });
    expect((await at.drive(at.get())).status).toBe(401);
    expect(at.server.state.grants).toBe(2);
    expect((await at.drive(at.get())).status).toBe(401);
    expect(at.server.state.grants).toBe(3);
  });

  it.each([
    ["GitHub gives the same ETag to each token", false, [201, 200, 201, 304, 304]],
    ["GitHub puts the token in the ETag", true, [201, 200, 201, 200, 304]],
  ])("gives the right answer after the token changes when %s", async (_name, tokenInEtag, statuses) => {
    const at = world({ tokenInEtag });
    await at.drive(at.get());
    await at.clock.advance(TOKEN_LIFE_MS);
    expect((await at.drive(at.get())).body).toEqual(at.body);
    expect((await at.get()).body).toEqual(at.body);
    expect(at.server.sent.map((each) => each.status)).toEqual(statuses);
    at.body.total_count = 1;
    expect((await at.get()).body).toEqual(at.body);
  });

  it("sends no token after its end and has one grant at a time, for each sequence of requests, waits and revokes", async () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant("get" as const), count: fc.integer({ min: 1, max: 4 }) }),
      fc.record({ kind: fc.constant("wait" as const), ms: fc.integer({ min: 0, max: 2 * TOKEN_LIFE_MS }) }),
      fc.record({ kind: fc.constant("revoke" as const) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 8 }), async (steps) => {
        const at = world();
        let reasons = 1;
        let refused = 0;
        for (const each of steps) {
          if (each.kind === "wait") {
            await at.clock.advance(each.ms);
            reasons += 1;
          } else if (each.kind === "revoke") {
            at.server.revoke();
            reasons += 1;
            refused += 4;
          } else {
            const answers = await at.drive(Promise.all(Array.from({ length: each.count }, () => at.get())));
            expect(answers.every((answer) => answer.status === 200)).toBe(true);
          }
        }
        expect(at.server.state.mostOpen).toBeLessThanOrEqual(1);
        expect(at.server.state.grants).toBeLessThanOrEqual(reasons);
        expect(at.server.sent.filter((exchange) => exchange.status === 401).length).toBeLessThanOrEqual(refused);
      }),
      { seed: seedOf("app-credential/tokens"), numRuns: 40 },
    );
  });
});

describe("a grant that fails", () => {
  const REPLY = (status: number, body: unknown, headers: Record<string, string> = {}): RestReply => ({ status, body, headers });
  it.each<[string, () => Promise<RestReply> | RestReply, RegExp]>([
    ["no answer", () => Promise.reject(new Error("socket hang up")), /socket hang up/],
    ["a status 502", () => REPLY(502, null), /did not give a token of the installation 34 of the App 12: status 502/],
    ["a status 401", () => REPLY(401, { message: "SECRET-BODY" }), /status 401. The key is not a key of this App, or the clock of the host is wrong/],
    ["a status 404", () => REPLY(404, { message: "SECRET-BODY" }), /status 404. The App has no such installation/],
    ["a body with no token", () => REPLY(201, { expires_at: "2026-01-05T13:00:00Z" }), /has no valid token/],
    ["a token with a line break", () => REPLY(201, { token: "ghs_SECRET-BODY\nx", expires_at: "2026-01-05T13:00:00Z" }), /has no valid token/],
    ["a bad time", () => REPLY(201, { token: "ghs_SECRET-BODY", expires_at: "soon" }), /has no valid token/],
    ["a token after its end", () => REPLY(201, { token: "ghs_SECRET-BODY", expires_at: "2026-01-05T11:00:00Z" }), /has its end before the time of the host/],
  ])("tells the fault for %s, and the next request gets a new token", async (_name, fault, text) => {
    const at = world({ grant: (count) => (count === 1 ? fault() : null) });
    const error = await at.drive(at.get()).then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(error?.message).toMatch(text);
    expect(error?.message).not.toContain("SECRET-BODY");
    expect((await at.drive(at.get())).status).toBe(200);
  });

  it("ends with the signal of the request when GitHub is silent, and does not keep the grant", async () => {
    const at = world({ grant: (count, signal) => (count === 1 ? new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("The signal stopped the call.")))) : null) });
    const stop = new AbortController();
    const waiting = at.get(stop.signal);
    waiting.catch(() => {});
    for (let turn = 0; turn < 10; turn += 1) await settle();
    expect(at.server.state.open).toBe(1);
    stop.abort();
    await expect(waiting).rejects.toThrow("The signal stopped the call.");
    expect((await at.drive(at.get())).status).toBe(200);
  });

  it("sends no second grant in the wait after a refusal for the rate, and names the App in the wait", async () => {
    const at = world({ grant: (count) => (count === 1 ? REPLY(429, null, { "retry-after": "300" }) : null) });
    await expect(at.drive(at.get())).rejects.toThrow(/status 429/);
    await expect(at.drive(at.get())).rejects.toThrow(/longest wait/);
    expect(at.server.state.grants).toBe(1);
    expect(at.waits.map(([wait, credential]) => [wait.waitMs, credential])).toEqual([[300_000, "app:12"]]);
    await at.clock.advance(300_000);
    expect((await at.drive(at.get())).status).toBe(200);
  });

  it("uses a token with a short life for one half of its life", async () => {
    const at = world({ grant: (count) => (count === 1 ? REPLY(201, { token: "ghs_short-life", expires_at: new Date(EPOCH + 60_000).toISOString() }) : null), answer: () => ({ status: 200, body: null }) });
    // The fake does not know this token, thus each use of it gets a 401 and a new token. The check only gets the token.
    const check = () => at.drive(at.check([], never));
    await check();
    await at.clock.advance(29_000 - at.clock.now());
    await check();
    expect(at.server.state.grants).toBe(1);
    await at.clock.advance(1000);
    await check();
    expect(at.server.state.grants).toBe(2);
  });
});

describe("the owners", () => {
  it("sends the requests of each owner with the installation of that owner, and the others with the token", async () => {
    const other = appKeys();
    const clock = fakeClock(0);
    const wall = (): number => EPOCH + clock.now();
    const paths: string[] = [];
    const server = fakeAppServer({
      installations: [INSTALLATION, { app: 56, installation: 78, owner: "hexa", publicKey: other.publicKey, permissions: PERMISSIONS }],
      wall,
      answer: ({ path }) => ({ status: 200, body: { path } }),
    });
    const open = (app: GitHubApp, key: typeof KEYS.privateKey) =>
      appGitHubApi({ url: "https://api.github.com", app, key, wall, onWait: () => {}, onSecret: () => {} }, { transport: server.transport, clock }).api;
    const apps = new Map([
      ["octo", open(APP, KEYS.privateKey)],
      ["Hexa", open({ owner: "hexa", app: 56, installation: 78, key: "/keys/hexa.pem" }, other.privateKey)],
    ]);
    const token = { request: ({ path }: GitHubRequest) => (paths.push(path), Promise.resolve({ status: 200, body: null })) };
    const api = routedGitHubApi(apps, token);
    const get = (path: string) => api.request({ method: "GET", path, query: {}, body: null }, never);
    expect(await get("/repos/octo/app/actions/runners")).toEqual({ status: 200, body: { path: "/repos/octo/app/actions/runners" } });
    expect((await get("/repos/hexa/tool/actions/runners")).status).toBe(200);
    expect((await get("/orgs/hexa/actions/runners")).status).toBe(200);
    await get("/repos/third/app/actions/runners");
    await get("/repos/octopus/app/actions/runners");
    expect(paths).toEqual(["/repos/third/app/actions/runners", "/repos/octopus/app/actions/runners"]);
    expect((await read()).calls).toEqual({
      "app:12 installation-token ok": 1,
      "app:56 installation-token ok": 1,
      "installation:34 runners ok": 1,
      "installation:78 runners ok": 2,
    });
    await expect(routedGitHubApi(apps, null).request({ method: "GET", path: "/repos/third/app", query: {}, body: null }, never)).rejects.toThrow("The program has no credential for the request GET /repos/third/app.");
  });
});

describe("the check of an App", () => {
  const checkOf = async (over: Partial<FakeInstallation>, app: Partial<GitHubApp> = {}, organization = false) => {
    const at = world({ installations: [{ ...INSTALLATION, ...over }] }, app);
    return at.drive(at.check(neededPermissions(organization), never));
  };

  it("names the App, its account and the permissions, and passes with each necessary permission", async () => {
    expect(await checkOf({})).toEqual({
      owner: "octo",
      app: 12,
      installation: 34,
      account: "octo",
      repositories: "selected",
      granted: [
        { name: "actions", level: "read" },
        { name: "metadata", level: "read" },
        { name: "administration", level: "write" },
      ],
      missing: [],
      pass: true,
      problems: [],
    });
    expect((await checkOf({ permissions: { ...PERMISSIONS, administration: "admin", actions: "write" } })).pass).toBe(true);
  });

  it("names each missing permission, for a repository and for an organization", async () => {
    const repository = await checkOf({ permissions: { administration: "read", metadata: "read" } });
    expect([repository.pass, repository.missing]).toEqual([false, [{ name: "administration", level: "write" }, { name: "actions", level: "read" }]]);
    const organization = await checkOf({}, {}, true);
    expect(organization.problems).toEqual(["The installation does not have the permission organization_self_hosted_runners: write."]);
  });

  it("names a wrong account, a suspended installation, a wrong installation and a wrong App", async () => {
    expect((await checkOf({ owner: "hexa" })).problems).toEqual(["The installation is on the account hexa, not on octo."]);
    expect((await checkOf({ suspended: true })).problems).toEqual(["The installation is suspended."]);
    expect((await checkOf({}, { installation: 35 })).problems).toEqual(["GitHub did not give the record of the installation 35 of the App 12: status 404. The App has no such installation."]);
    expect((await checkOf({}, { app: 13 })).problems).toEqual([
      "GitHub did not give the record of the installation 34 of the App 13: status 401. The key is not a key of this App, or the clock of the host is wrong.",
    ]);
  });
});

describe("the telemetry of an App", () => {
  it("has the calls of each credential, a span for each grant and exchange, and no secret", async () => {
    const at = world();
    await at.drive(at.get());
    await at.clock.advance(5000);
    at.server.revoke();
    await at.drive(at.get());
    expect(await read()).toEqual({
      calls: { "app:12 installation-token ok": 2, "installation:34 runners ok": 1, "installation:34 runners error": 1, "installation:34 runners not-modified": 1 },
      remaining: { "installation:34": 4999 },
    });
    const spans = await capture.spans();
    const grants = spans.filter((span) => span.name === "polite_crawler.token");
    expect(grants.map((span) => span.attributes["polite_crawler.token.reason"])).toEqual(["first", "dropped"]);
    const posts = spans.filter((span) => span.attributes["http.request.method"] === "POST");
    expect(posts.map((span) => span.parentSpanContext?.spanId)).toEqual(grants.map((span) => span.spanContext().spanId));
    expect(spans.filter((span) => span.attributes["http.request.method"] === "GET").map((span) => span.attributes["http.response.status_code"])).toEqual([200, 401, 304]);

    // Two JWTs and two tokens. The fake got each of them, thus the list is complete.
    expect(new Set(at.secrets)).toEqual(new Set(at.server.sent.map((each) => each.credential)));
    expect(at.secrets).toHaveLength(4);
    const all = inspect([spans.map(({ name, attributes, events, status, links }) => ({ name, attributes, events, status, links })), await capture.metricPoints(), await capture.logRecords()], { depth: 12, maxArrayLength: null, maxStringLength: null });
    for (const secret of [...at.secrets, ...at.secrets.flatMap((each) => each.split(".").slice(1)), KEYS.pem.split("\n")[1] ?? ""]) expect(all).not.toContain(secret);
  });
});
