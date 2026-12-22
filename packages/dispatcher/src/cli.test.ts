import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import { countingSuffix, FAKE_POOL_PRIVILEGES, fakeFolders, fakeGitHubApi, fakeProxmox, fakeWorld, type FakeFolders, type FakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { fakeClock, fakeProcess } from "@mark1russell7/service/testing";
import type { RestExchange, RestReply } from "@procedures/gh";
import { describe, expect, it } from "vitest";
import { appKeys, EPOCH, fakeAppServer, TOKEN_LIFE_MS, type FakeAppOptions } from "./app-fake.ts";
import { appGitHubApi, FILE_SUFFIX, fileExists, main, nodePorts, parseCommand, readFirstList, readSecretFiles, restGitHubApi, ROUND_UNSETTLED, USAGE, USER_AGENT, type CliIo } from "./cli.ts";
import { doc, GITHUB_TOKEN, groupApi, ORGANIZATION, PROXMOX_TOKEN, REPO, settle, wireOf } from "./fixtures.ts";
import { ROUND_PASSES } from "./index.ts";
import { KeyFileError } from "./key-file.ts";
import { GITHUB_API_URL, SECRET_VARIABLES, type ProgramPorts } from "./program.ts";

const ENV = { [SECRET_VARIABLES.github]: GITHUB_TOKEN, [SECRET_VARIABLES.proxmox]: PROXMOX_TOKEN };
const FILE = "program.json";

/** This function gives the parts of Node.js of a test: the files, the environment, and the lines of each output. */
const memoryIo = (files: Readonly<Record<string, string>>, env: Readonly<Record<string, string | undefined>> = ENV) => {
  const out: string[] = [];
  const err: string[] = [];
  const read: string[] = [];
  const io: CliIo = {
    env,
    readText: (path) => {
      read.push(path);
      const text = files[path];
      return text === undefined ? Promise.reject(Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" })) : Promise.resolve(text);
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
  return { io, out, err, read };
};

/** This function gives the transport of a fake Proxmox VE whose token has the privileges of a test. The default is each privilege. */
const pveWith = (permissions?: Readonly<Record<string, Readonly<Record<string, 0 | 1>>>>) =>
  wireOf(fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], ...(permissions === undefined ? {} : { permissions }) }).api);

/** This function gives the ports of a check: a GitHub API, a fake Proxmox VE, and a signal that does not stop. */
const checkPorts = (api: GitHubApi<AbortSignal>, opened: { url: string; token: string }[] = []): Partial<ProgramPorts> => ({
  github: (options) => {
    opened.push({ url: options.url, token: options.token });
    return api;
  },
  proxmox: () => pveWith(),
  exists: () => Promise.resolve(false),
  signal: new AbortController().signal,
});

const SECRET_TEXTS = [GITHUB_TOKEN, PROXMOX_TOKEN, "0123-secret-of-proxmox"];

describe("parseCommand", () => {
  it.each([
    [["program.json"], { kind: "run", path: "program.json", mode: "service" }],
    [["--check", "program.json"], { kind: "run", path: "program.json", mode: "check" }],
    [["program.json", "--check"], { kind: "run", path: "program.json", mode: "check" }],
    [["program.json", "--round"], { kind: "run", path: "program.json", mode: "round" }],
    [["-h"], { kind: "help" }],
    [["program.json", "--bad", "--help"], { kind: "help" }],
  ])("reads %j", (args, command) => {
    expect(parseCommand(args)).toEqual(command);
  });

  it.each([
    [[], "The command has no path of a program."],
    [["--check"], "The command has no path of a program."],
    [["a.json", "b.json"], "The command takes one path of a program."],
    [["a.json", "--check", "--check"], "The option --check is in the command two times."],
    [["a.json", "--round", "--round"], "The option --round is in the command two times."],
    [["a.json", "--check", "--round"], "The command takes the option --check or the option --round, not the two."],
    [["a.json", "--round", "--check"], "The command takes the option --check or the option --round, not the two."],
    [["a.json", "--dry-run"], "The option --dry-run is not an option of the command."],
  ])("refuses %j", (args, problem) => {
    expect(parseCommand(args)).toEqual({ kind: "usage", problem });
  });
});

describe("main", () => {
  it("writes the help to stdout with the exit code 0, and reads no file", async () => {
    const at = memoryIo({});
    expect(await main(["--help"], at.io)).toBe(0);
    expect(at.out).toEqual([USAGE]);
    expect(at.err).toEqual([]);
    expect(at.read).toEqual([]);
  });

  it("gives a bad command the exit code 2, with its problem and the help on stderr", async () => {
    const at = memoryIo({});
    expect(await main(["a.json", "b.json"], at.io)).toBe(2);
    expect(at.err).toEqual(["The command takes one path of a program.", USAGE]);
    expect(at.read).toEqual([]);
  });

  it("names the code of a program file that it cannot read", async () => {
    const at = memoryIo({});
    expect(await main(["missing.json"], at.io)).toBe(1);
    expect(at.err).toEqual(["The command cannot read the program file missing.json (ENOENT)."]);
  });

  it("refuses a program file that is not JSON", async () => {
    const at = memoryIo({ [FILE]: "{ format:" });
    expect(await main([FILE], at.io)).toBe(1);
    expect(at.err).toEqual([`The program file ${FILE} is not JSON.`]);
  });

  it("gives each problem of the program and of the tokens together, and names no value of a token", async () => {
    const env = { [SECRET_VARIABLES.proxmox]: "a-bad-proxmox-value" };
    const at = memoryIo({ [FILE]: JSON.stringify(doc({ profile: "fast" })) }, env);
    expect(await main([FILE], at.io)).toBe(1);
    expect(at.err.length).toBe(3);
    expect(at.err.slice(1)).toEqual([
      `The variable ${SECRET_VARIABLES.github} is not set.`,
      `The variable ${SECRET_VARIABLES.proxmox} is not of the form USER@REALM!TOKENID=SECRET.`,
    ]);
    expect(at.err[0]).toMatch(/profile/);
    expect(at.err.join("\n")).not.toContain("a-bad-proxmox-value");
    expect(at.out).toEqual([]);
  });

  it("checks a program with --check: the runner group, the declaration, then one line checked, and starts nothing", async () => {
    const github = groupApi();
    const opened: { url: string; token: string }[] = [];
    const at = memoryIo({ [FILE]: JSON.stringify(doc(ORGANIZATION)) });
    expect(await main([FILE, "--check"], at.io, checkPorts(github.api, opened))).toBe(0);
    expect(at.err).toEqual([]);
    expect(at.out.map((line) => (JSON.parse(line) as { event: string }).event)).toEqual(["runner-group", "declaration", "privileges", "checked"]);
    expect(opened).toEqual([{ url: GITHUB_API_URL, token: GITHUB_TOKEN }]);
    expect(github.requests.length).toBe(2);
    for (const secret of SECRET_TEXTS) expect(at.out.join("\n")).not.toContain(secret);
  });

  it("refuses a program with --check when the token has no privilege for the field macPrefix, and passes it without the field", async () => {
    const pool = Object.fromEntries(FAKE_POOL_PRIVILEGES.filter((each) => each !== "VM.Config.Network").map((each) => [each, 1 as const]));
    const pve = pveWith({ "/pool/runners": pool, "/vms/9000": { "VM.Audit": 1, "VM.Clone": 1 }, "/storage/local-lvm": { "Datastore.AllocateSpace": 1 }, "/sdn/zones/localnetwork/vmbr0": { "SDN.Use": 1 } });
    const check = async (over: Record<string, unknown>) => {
      const at = memoryIo({ [FILE]: JSON.stringify(doc({ proxmox: { ...(doc()["proxmox"] as object), ...over } })) });
      const code = await main([FILE, "--check"], at.io, { ...checkPorts(groupApi().api), proxmox: () => pve });
      return { code, err: at.err, last: (JSON.parse(at.out.at(-1) ?? "null") as { event: string }).event };
    };
    expect(await check({ macPrefix: "02:72:64" })).toEqual({
      code: 1,
      err: ["The token does not have the privilege VM.Config.Network on /pool/runners. The provider sets the MAC address of the field macPrefix with it."],
      last: "privileges",
    });
    expect(await check({})).toEqual({ code: 0, err: [], last: "checked" });
  });

  it("refuses a program with --check when the token cannot read the memory of a machine, and passes it when the program does not read it", async () => {
    const pool = Object.fromEntries(FAKE_POOL_PRIVILEGES.filter((each) => each !== "VM.GuestAgent.FileRead").map((each) => [each, 1 as const]));
    const pve = pveWith({ "/pool/runners": pool, "/vms/9000": { "VM.Audit": 1, "VM.Clone": 1 }, "/storage/local-lvm": { "Datastore.AllocateSpace": 1 }, "/sdn/zones/localnetwork/vmbr0": { "SDN.Use": 1 } });
    const check = async (over: Record<string, unknown>) => {
      const at = memoryIo({ [FILE]: JSON.stringify(doc({ proxmox: { ...(doc()["proxmox"] as object), ...over } })) });
      return { code: await main([FILE, "--check"], at.io, { ...checkPorts(groupApi().api), proxmox: () => pve }), err: at.err };
    };
    expect(await check({})).toEqual({
      code: 1,
      err: ["The token does not have the privilege VM.GuestAgent.FileRead or VM.Monitor on /pool/runners. The provider reads the memory of each machine with it."],
    });
    expect(await check({ memory: false })).toEqual({ code: 0, err: [] });
  });

  it("refuses a runner group that admits a repository that the program does not serve", async () => {
    const at = memoryIo({ [FILE]: JSON.stringify(doc(ORGANIZATION)) });
    expect(await main([FILE, "--check"], at.io, checkPorts(groupApi({}, [REPO, "octo/secret"]).api))).toBe(1);
    expect(at.err).toEqual(['The runner group 3: The group admits the repository "octo/secret", and the dispatcher does not serve it.']);
  });

  it("removes each form of each token from an error text", async () => {
    const api: GitHubApi<AbortSignal> = {
      request: () => Promise.reject(new Error(`No answer for ${GITHUB_TOKEN}, ${encodeURIComponent(PROXMOX_TOKEN)} and 0123-secret-of-proxmox.`)),
    };
    const at = memoryIo({ [FILE]: JSON.stringify(doc(ORGANIZATION)) });
    expect(await main([FILE, "--check"], at.io, checkPorts(api))).toBe(1);
    expect(at.err).toEqual(["No answer for [secret], [secret] and [secret]."]);
  });

  describe("with a GitHub App", () => {
    const KEYS = appKeys();
    const APPS = { github: { apps: [{ owner: "octo", app: 12, installation: 34, key: "/keys/app.pem" }] } };
    const PERMISSIONS = { administration: "write", actions: "read", metadata: "read" };
    const NO_TOKEN_ENV = { [SECRET_VARIABLES.proxmox]: PROXMOX_TOKEN };
    /** This function gives the ports of a program on a fake GitHub with one installation of the App. */
    const appPorts = (over: Partial<FakeAppOptions> = {}, permissions: Readonly<Record<string, string>> = PERMISSIONS, clock = fakeClock(0)) => {
      const wall = (): number => EPOCH + clock.now();
      const server = fakeAppServer({ installations: [{ app: 12, installation: 34, owner: "octo", publicKey: KEYS.publicKey, permissions }], wall, answer: () => ({ status: 404, body: null }), ...over });
      const ports: Partial<ProgramPorts> = {
        github: () => {
          throw new Error("The program made a client with the token of the environment.");
        },
        githubApp: (options) => appGitHubApi(options, { transport: server.transport, clock }),
        appKey: () => Promise.resolve(KEYS.pem),
        proxmox: () => pveWith(),
        exists: () => Promise.resolve(false),
        signal: new AbortController().signal,
        wall,
      };
      return { server, ports, clock };
    };
    /** This function tells which secrets of the fake a text has. */
    const leaks = (server: ReturnType<typeof fakeAppServer>, text: string): string[] => [...server.sent.map((each) => each.credential), ...KEYS.pem.split("\n").filter((line) => line.length > 20)].filter((secret) => text.includes(secret));

    it("checks the App with --check: its id, its permissions and the missing ones, with no token of the environment and no secret", async () => {
      const at = memoryIo({ [FILE]: JSON.stringify(doc(APPS)) }, NO_TOKEN_ENV);
      const { server, ports } = appPorts();
      expect([await main([FILE, "--check"], at.io, ports), at.err]).toEqual([0, []]);
      const lines = at.out.map((line) => JSON.parse(line) as { event: string; check?: unknown });
      expect(lines.map((line) => line.event)).toEqual(["github-app", "declaration", "privileges", "checked"]);
      expect(lines[0]?.check).toMatchObject({ owner: "octo", app: 12, installation: 34, account: "octo", missing: [], pass: true });
      expect(server.sent.map((each) => each.status)).toEqual([200, 201]);
      expect(leaks(server, at.out.join("\n"))).toEqual([]);
    });

    it("tells each missing permission before the check of the runner group, with the exit code 1", async () => {
      const github = { ...ORGANIZATION["github"] as object, ...APPS.github };
      const at = memoryIo({ [FILE]: JSON.stringify(doc({ github })) }, NO_TOKEN_ENV);
      const { ports } = appPorts({}, { metadata: "read", organization_self_hosted_runners: "read" });
      expect(await main([FILE, "--check"], at.io, ports)).toBe(1);
      expect(at.err).toEqual([
        "The App 12 for octo: The installation does not have the permission organization_self_hosted_runners: write.",
        "The App 12 for octo: The installation does not have the permission actions: read.",
      ]);
      expect(at.out.map((line) => (JSON.parse(line) as { event: string }).event)).toEqual(["github-app"]);
    });

    it("names the path of a key file that it cannot use, and no text of the file", async () => {
      const run = async (appKey: () => Promise<string>) => {
        const at = memoryIo({ [FILE]: JSON.stringify(doc(APPS)) }, NO_TOKEN_ENV);
        expect(await main([FILE, "--check"], at.io, { ...appPorts().ports, appKey })).toBe(1);
        expect(at.out).toEqual([]);
        return at.err;
      };
      const what = "the key file of the App 12 at /keys/app.pem";
      expect(await run(() => Promise.resolve("SECRET-KEY"))).toEqual([`The text of ${what} is not an RSA private key in PEM form with no passphrase.`]);
      expect(await run(() => Promise.reject(Object.assign(new Error("ENOENT: SECRET-KEY"), { code: "ENOENT" })))).toEqual([`The command cannot use ${what} (ENOENT).`]);
      expect(await run(() => Promise.reject(new KeyFileError("It is not a file.")))).toEqual([`The command cannot use ${what}. It is not a file.`]);
    });

    it("needs the token of the environment only for an owner with no App", async () => {
      const rules = { ...(doc()["rules"] as object), repositories: [REPO, "hexa/tool"] };
      const at = memoryIo({ [FILE]: JSON.stringify(doc({ ...APPS, rules })) }, NO_TOKEN_ENV);
      expect(await main([FILE, "--check"], at.io, appPorts().ports)).toBe(1);
      expect(at.err).toEqual([`The variable ${SECRET_VARIABLES.github} is not set.`]);
      const opened: string[] = [];
      const both = memoryIo({ [FILE]: JSON.stringify(doc({ ...APPS, rules })) });
      const github: ProgramPorts["github"] = ({ token }) => (opened.push(token), groupApi().api);
      expect([await main([FILE, "--check"], both.io, { ...appPorts().ports, github }), both.err]).toEqual([0, []]);
      expect(opened).toEqual([GITHUB_TOKEN]);
    });

    it("runs a program for more than the life of a token: the machines continue, and no output, span, metric or log record has a secret", async () => {
      const capture = captureTelemetry();
      const unregister = capture.register();
      try {
        const clock = fakeClock(0);
        const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
        const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
        const process = fakeProcess({ clock });
        const github = fakeGitHubApi(world).api;
        let echo = false;
        const { server, ports } = appPorts(
          {
            answer: (request) => {
              // The text of an error of a library can have the credential of its request.
              if (echo) throw new Error(`No answer of the server api.github.com for the credential ${tokenNow()}.`);
              return github.request(request, new AbortController().signal);
            },
          },
          PERMISSIONS,
          clock,
        );
        const tokenNow = (): string => server.sent.findLast((each) => each.credential.startsWith("ghs_"))?.credential ?? "";
        const at = memoryIo({ [FILE]: JSON.stringify(doc(APPS)) }, NO_TOKEN_ENV);
        let code: number | null = null;
        const ended = main([FILE], at.io, { ...ports, proxmox: () => wireOf(pve.api), clock, process, random: () => 0, suffix: countingSuffix() }).then((exit) => {
          code = exit;
        });
        const advance = async (ms: number, step: number): Promise<void> => {
          for (let moved = 0; moved < ms && code === null; moved += step) {
            await clock.advance(step);
            pve.tick();
            // The fake GitHub uses turns of the event loop. Each request of a pass must have its end before the clock moves.
            for (let turn = 0; turn < 24; turn += 1) await settle();
          }
        };
        await advance(1000, 100);
        world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [{ labels: ["run-100-1"], duration: 4000 }]);
        await advance(4_000_000, 1000);
        // The fake Proxmox VE has no runners, so each machine ends with no job, and the dispatcher makes the next one.
        const made = at.out.map((line) => JSON.parse(line) as { event: string; report?: { at: number; made: unknown[] } }).filter(({ event, report }) => event === "pass" && (report?.made.length ?? 0) > 0);
        expect(made.at(0)?.report?.at).toBeLessThan(TOKEN_LIFE_MS);
        expect(made.at(-1)?.report?.at).toBeGreaterThan(TOKEN_LIFE_MS);
        expect(server.state).toMatchObject({ grants: 2, mostOpen: 1 });
        echo = true;
        await advance(20_000, 1000);
        process.signal("SIGTERM");
        await advance(30_000, 100);
        await ended;
        expect(code).toBe(0);
        const output = [...at.out, ...at.err].join("\n");
        expect(output).toContain("No answer of the server api.github.com for the credential [secret].");
        // The core cuts the text of an error. Thus the test also looks for the start of each credential.
        expect(output).not.toMatch(/ghs_|eyJ/);
        expect(leaks(server, output)).toEqual([]);
        const spans = (await capture.spans()).map(({ name, attributes, events, status }) => ({ name, attributes, events, status }));
        const records = (await capture.logRecords()).map(({ body, attributes }) => ({ body, attributes }));
        const telemetry = inspect([spans, records, await capture.metricPoints()], { depth: 12, maxArrayLength: null, maxStringLength: null });
        expect(telemetry).toContain("polite_crawler.token");
        expect(telemetry).not.toMatch(/ghs_|eyJ/);
        expect(leaks(server, telemetry)).toEqual([]);
      } finally {
        unregister();
        await capture.shutdown();
      }
    });
  });

  it("runs a program on fakes: a job ends, the log lines have no token and no configuration, and a SIGTERM gives the exit code 0", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const process = fakeProcess({ clock });
    const at = memoryIo({ [FILE]: JSON.stringify(doc()) });
    let code: number | null = null;
    const ended = main([FILE], at.io, {
      github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
      proxmox: () => wireOf(pve.api),
      exists: () => Promise.resolve(false),
      clock,
      process,
      random: () => 0,
      suffix: countingSuffix(),
    }).then((exit) => {
      code = exit;
    });
    const advance = async (ms: number, step: number): Promise<void> => {
      for (let moved = 0; moved < ms && code === null; moved += step) {
        await clock.advance(step);
        pve.tick();
        await settle();
      }
    };
    await advance(1000, 100);
    world.addRun(
      { repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" },
      [{ labels: ["run-100-1"], duration: 4000 }],
    );
    await advance(30_000, 500);
    expect(pve.vms().filter((vm) => !vm.template).length).toBe(1);

    process.signal("SIGTERM");
    await advance(20_000, 100);
    await ended;
    expect(code).toBe(0);
    expect(at.err).toEqual([]);
    const events = at.out.map((line) => (JSON.parse(line) as { event: string }).event);
    expect(events[0]).toBe("declaration");
    expect(events).toContain("pass");
    for (const secret of [...SECRET_TEXTS, ...world.secrets()]) expect(at.out.join("\n")).not.toContain(secret);
  });
});

describe("the files of the tokens", () => {
  const GITHUB_FILE = "/run/credentials/runner-dispatch.service/github.token";
  const PROXMOX_FILE = "/run/credentials/runner-dispatch.service/proxmox.token";
  const FILE_ENV = { [`${SECRET_VARIABLES.github}${FILE_SUFFIX}`]: GITHUB_FILE, [`${SECRET_VARIABLES.proxmox}${FILE_SUFFIX}`]: PROXMOX_FILE };

  it("reads each token from the file of its variable, removes one line break at the end, and writes no token", async () => {
    const github = groupApi();
    const opened: { url: string; token: string }[] = [];
    const files = { [FILE]: JSON.stringify(doc(ORGANIZATION)), [GITHUB_FILE]: `${GITHUB_TOKEN}\n`, [PROXMOX_FILE]: `${PROXMOX_TOKEN}\r\n` };
    const at = memoryIo(files, FILE_ENV);
    expect(await main([FILE, "--check"], at.io, checkPorts(github.api, opened))).toBe(0);
    expect(at.err).toEqual([]);
    expect(opened).toEqual([{ url: GITHUB_API_URL, token: GITHUB_TOKEN }]);
    expect(at.read).toEqual([FILE, GITHUB_FILE, PROXMOX_FILE]);
    for (const secret of SECRET_TEXTS) expect(at.out.join("\n")).not.toContain(secret);
  });

  it("removes each form of each token of a file from an error text", async () => {
    const api: GitHubApi<AbortSignal> = {
      request: () => Promise.reject(new Error(`No answer for ${GITHUB_TOKEN}, ${encodeURIComponent(PROXMOX_TOKEN)} and 0123-secret-of-proxmox.`)),
    };
    const at = memoryIo({ [FILE]: JSON.stringify(doc(ORGANIZATION)), [GITHUB_FILE]: `${GITHUB_TOKEN}\n`, [PROXMOX_FILE]: PROXMOX_TOKEN }, FILE_ENV);
    expect(await main([FILE, "--check"], at.io, checkPorts(api))).toBe(1);
    expect(at.err).toEqual(["No answer for [secret], [secret] and [secret]."]);
  });

  it("refuses a token in a variable and in a file, and a file that it cannot read, with no text of a token", async () => {
    const env = { ...FILE_ENV, [SECRET_VARIABLES.github]: GITHUB_TOKEN };
    const at = memoryIo({ [FILE]: JSON.stringify(doc()), [GITHUB_FILE]: GITHUB_TOKEN }, env);
    expect(await main([FILE, "--check"], at.io, checkPorts(groupApi().api))).toBe(1);
    expect(at.err).toEqual([
      `The variables ${SECRET_VARIABLES.github} and ${SECRET_VARIABLES.github}${FILE_SUFFIX} are both set. Give one of the two.`,
      `The command cannot read the file of the variable ${SECRET_VARIABLES.proxmox}${FILE_SUFFIX} at ${PROXMOX_FILE} (ENOENT).`,
    ]);
    for (const secret of SECRET_TEXTS) expect([...at.out, ...at.err].join("\n")).not.toContain(secret);
  });

  it("reads no file of the token of Proxmox VE for a program with no Proxmox provider", async () => {
    const read: string[] = [];
    const result = await readSecretFiles(
      FILE_ENV,
      (path) => {
        read.push(path);
        return Promise.resolve(`${GITHUB_TOKEN}\n`);
      },
      { proxmox: false },
    );
    expect(result).toEqual({ ok: true, env: { ...FILE_ENV, [SECRET_VARIABLES.github]: GITHUB_TOKEN } });
    expect(read).toEqual([GITHUB_FILE]);
  });
});

describe("main --round", () => {
  const FOLDER_DOC = JSON.stringify(doc({ proxmox: undefined, folder: { root: "/run/runner-dispatch/folders" } }));
  const GITHUB_ONLY = { [SECRET_VARIABLES.github]: GITHUB_TOKEN };

  /** This function starts a round on fakes, and moves the clock until the command ends. */
  const roundOn = async (setUp: (world: FakeWorld, folders: FakeFolders) => void = () => {}) => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const folders = fakeFolders();
    const process = fakeProcess({ clock });
    setUp(world, folders);
    const at = memoryIo({ [FILE]: FOLDER_DOC }, GITHUB_ONLY);
    let code: number | null = null;
    const ended = main([FILE, "--round"], at.io, {
      github: () => fakeGitHubApi(world).api as GitHubApi<AbortSignal>,
      proxmox: () => {
        throw new Error("A program with the folder provider makes no transport of Proxmox VE.");
      },
      folders: () => folders.store,
      exists: () => Promise.resolve(false),
      clock,
      process,
      suffix: countingSuffix(),
    }).then((exit) => {
      code = exit;
    });
    const drive = async (steps: number): Promise<void> => {
      for (let step = 0; step < steps && code === null; step += 1) {
        await settle();
        await clock.advance(1000);
      }
    };
    return { at, world, folders, process, ended, drive, code: () => code };
  };

  /** This function gives the result of the line round of the log. */
  const resultOf = (out: readonly string[]): unknown => (out.map((line) => JSON.parse(line) as { event: string; result?: unknown }).find((line) => line.event === "round") ?? {}).result;

  it("does one pass with no job, logs a settled round, and gives the exit code 0, with no token of Proxmox VE", async () => {
    const run = await roundOn();
    await run.drive(20);
    await run.ended;
    expect(run.code()).toBe(0);
    expect(run.at.err).toEqual([]);
    expect(resultOf(run.at.out)).toEqual({ passes: 1, end: "settled", failures: 0 });
    expect(run.folders.changes()).toEqual([]);
  });

  it("writes the folder of a machine for a queued job, then settles on the next pass, and no log line has the configuration", async () => {
    const run = await roundOn((world) =>
      world.addRun(
        { repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" },
        [{ labels: ["run-100-1"], duration: 4000 }],
      ),
    );
    await run.drive(40);
    await run.ended;
    expect(run.code()).toBe(0);
    expect(resultOf(run.at.out)).toEqual({ passes: 2, end: "settled", failures: 0 });
    const tree = run.folders.tree();
    expect(tree.size).toBe(1);
    const files = [...tree.values()][0];
    expect([...(files?.keys() ?? [])].sort()).toEqual(["check.json", "configuration", "machine.json"]);
    const secrets = run.world.secrets();
    expect(secrets.length).toBe(1);
    expect(files?.get("configuration")).toContain(secrets[0] ?? "-");
    for (const secret of [...SECRET_TEXTS, ...secrets]) expect(run.at.out.join("\n")).not.toContain(secret);
  });

  it(`gives the exit code ${ROUND_UNSETTLED} when no pass of the round is settled`, async () => {
    const run = await roundOn((_, folders) => folders.fail("folders"));
    await run.drive(ROUND_PASSES * 10);
    await run.ended;
    expect(run.code()).toBe(ROUND_UNSETTLED);
    expect(resultOf(run.at.out)).toEqual({ passes: ROUND_PASSES, end: "bound", failures: ROUND_PASSES });
  });

  it("stops the round at a SIGTERM, with the exit code 0", async () => {
    const run = await roundOn((_, folders) => folders.fail("folders"));
    await run.drive(3);
    run.process.signal("SIGTERM");
    await run.drive(20);
    await run.ended;
    expect(run.code()).toBe(0);
    const result = resultOf(run.at.out) as { end: string; passes: number };
    expect(result.end).toBe("signal");
    expect(result.passes).toBeLessThan(ROUND_PASSES);
  });
});

describe("restGitHubApi", () => {
  /** This function gives a transport that answers from a script, and keeps each exchange. */
  const wire = (reply: (exchange: RestExchange, index: number) => RestReply) => {
    const sent: RestExchange[] = [];
    const transport = (exchange: RestExchange): Promise<RestReply> => {
      sent.push(exchange);
      return Promise.resolve(reply(exchange, sent.length - 1));
    };
    return { sent, transport };
  };

  it("sends a GET with the token, the user agent and the query on the base URL, and gives a stored answer for a 304", async () => {
    const at = wire((_, index) => (index === 0 ? { status: 200, headers: { etag: '"v1"' }, body: { total_count: 0 } } : { status: 304, headers: {}, body: null }));
    const api = restGitHubApi({ token: GITHUB_TOKEN, baseUrl: "https://ghe.example/api/v3", userAgent: USER_AGENT, transport: at.transport });
    const request = { method: "GET", path: "/orgs/octo/actions/runner-groups/3/repositories", query: { per_page: "100", page: "1" }, body: null } as const;
    const signal = new AbortController().signal;
    expect(await api.request(request, signal)).toEqual({ status: 200, body: { total_count: 0 } });
    expect(await api.request(request, signal)).toEqual({ status: 200, body: { total_count: 0 } });
    expect(at.sent.map((exchange) => exchange.url)).toEqual([
      "https://ghe.example/api/v3/orgs/octo/actions/runner-groups/3/repositories?page=1&per_page=100",
      "https://ghe.example/api/v3/orgs/octo/actions/runner-groups/3/repositories?page=1&per_page=100",
    ]);
    expect(at.sent[0]?.headers).toMatchObject({ authorization: `Bearer ${GITHUB_TOKEN}`, "user-agent": USER_AGENT });
    expect(at.sent[1]?.headers["if-none-match"]).toBe('"v1"');
  });

  it("sends a POST with its JSON body, and gives each status as an answer", async () => {
    const at = wire(() => ({ status: 422, headers: {}, body: { message: "Validation Failed" } }));
    const api = restGitHubApi({ token: GITHUB_TOKEN, transport: at.transport });
    const body = { name: "rd-1", runner_group_id: 3, labels: ["run-100-1"] };
    const answer = await api.request({ method: "POST", path: "/orgs/octo/actions/runners/generate-jitconfig", query: {}, body }, new AbortController().signal);
    expect(answer).toEqual({ status: 422, body: { message: "Validation Failed" } });
    expect(at.sent).toEqual([expect.objectContaining({ method: "POST", url: "https://api.github.com/orgs/octo/actions/runners/generate-jitconfig", body })]);
  });
});

describe("the ports of Node.js", () => {
  it("tells if the stop file is there, and gives an error that is not ENOENT to the caller", async () => {
    const folder = await mkdtemp(join(tmpdir(), "runner-dispatch-cli-"));
    try {
      const stop = join(folder, "stop");
      expect(await fileExists(stop)).toBe(false);
      expect(await fileExists(join(folder, "no-folder", "stop"))).toBe(false);
      await writeFile(stop, "");
      expect(await fileExists(stop)).toBe(true);
      await expect(fileExists("\0")).rejects.toThrow();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("reads the text of the first list, and gives null only when the file is not there", async () => {
    const folder = await mkdtemp(join(tmpdir(), "runner-dispatch-first-"));
    const signal = new AbortController().signal;
    try {
      const first = join(folder, "first");
      expect(await readFirstList(first, signal)).toBeNull();
      await writeFile(first, "octo/app run:1\n");
      expect(await readFirstList(first, signal)).toBe("octo/app run:1\n");
      expect(await readFirstList(join(first, "below"), signal)).toBeNull();
      await expect(readFirstList(folder, signal)).rejects.toThrow("EISDIR");
      await expect(readFirstList(first, AbortSignal.abort())).rejects.toThrow();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("writes each log line as one line of JSON, and keeps the ports of a test", () => {
    const lines: string[] = [];
    const exists = (): Promise<boolean> => Promise.resolve(true);
    const ports = nodePorts((line) => lines.push(line), { exists });
    ports.log({ event: "problem", text: "A problem." });
    expect(lines).toEqual(['{"event":"problem","text":"A problem."}']);
    expect(ports.exists).toBe(exists);
  });
});
