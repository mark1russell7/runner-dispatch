import { readFileSync } from "node:fs";
import { tracingChannel } from "node:diagnostics_channel";
import type { Server } from "node:net";
import { createDispatcher, DISPATCH_STATUS_FORMAT, type DispatchStatus } from "@mark1russell7/runner-dispatch";
import type { GitHubApi } from "@mark1russell7/runner-dispatch/github";
import type { ProxmoxTransport } from "@mark1russell7/runner-dispatch/proxmox-client";
import { countingSuffix, fakeFolders, fakeGitHubApi, fakeProxmox, fakeWorld, type FakeProxmox, type FakeWorld } from "@mark1russell7/runner-dispatch/testing";
import { UNIT_BOUND_RULE, type Lifecycle } from "@mark1russell7/service";
import { nodeHostPorts, probeOnce } from "@mark1russell7/service/host";
import { fakeClock, fakeProcess, type FakeClock } from "@mark1russell7/service/testing";
import { Client, HttpTransport, ms, pathToMethod } from "@procedures/client";
import type { ProcedureHost } from "@procedures/peer";
import { describe, expect, it } from "vitest";
import {
  GITHUB_API_URL,
  livenessUrl,
  MAX_APPS,
  needsGitHubToken,
  parseProgram,
  prepareProgram,
  readSecrets,
  runProgram,
  SECRET_VARIABLES,
  type LogLine,
  type Program,
  type ProgramPorts,
} from "./program.ts";
import { STATUS_PATH } from "./procedures.ts";
import { doc, GITHUB_TOKEN, groupApi, NO_APPS, noProxmox, ORGANIZATION, PROXMOX_TOKEN, PVE, REPO, SECRETS, settle, wireOf } from "./fixtures.ts";
import { recordsOfLogs } from "./measures-cli.ts";

const programOf = (over: Record<string, unknown> = {}): Program => {
  const read = parseProgram(doc(over));
  if (!read.ok) throw new Error(read.problems.join(" "));
  return read.value;
};

/** This constant is the field of a document with the folder provider. */
const FOLDER = { proxmox: undefined, folder: { root: "/run/runner-dispatch/folders" } } as const;

const problemsOf = (value: unknown): readonly string[] => {
  const read = parseProgram(value);
  return read.ok ? [] : read.problems;
};

describe("parseProgram", () => {
  it("reads a document, with the default URL of GitHub, no organization, no probes and the default files", () => {
    const read = parseProgram(doc());
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.github).toEqual({ url: GITHUB_API_URL, organization: null, runnerGroup: null, publicRepositories: false, apps: [] });
    expect(needsGitHubToken(read.value)).toBe(true);
    expect(read.value.probes).toBeNull();
    expect(read.value.proxmox?.files).toBeNull();
    expect(read.value.proxmox?.vmids).toBeNull();
    expect(read.value.proxmox?.macPrefix).toBeNull();
    expect(read.value.proxmox?.memory).toBe(true);
    expect(read.value.settings.sizes).toEqual(["small"]);
    expect(read.value.times.pass).toBe(10);
    expect(read.value.profile).toBe("local");
  });

  it("reads an organization with its runner group, the probes with the default host, the files, the VMIDs and a Windows path of the stop file", () => {
    const files = { check: "/run/rd/check.json", configuration: "/run/rd/configuration" };
    const vmids = { low: 9001, high: 9099 };
    const read = parseProgram(
      doc({
        github: { url: "https://ghe.example/api/v3/", organization: "octo", runnerGroup: 3, publicRepositories: true },
        probes: { port: 9464 },
        proxmox: { ...(doc()["proxmox"] as object), files, vmids, macPrefix: "02:72:64", memory: false },
        stop: "C:\\runner-dispatch\\stop",
        profile: "daemon",
      }),
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.github).toEqual({ url: "https://ghe.example/api/v3", organization: "octo", runnerGroup: 3, publicRepositories: true, apps: [] });
    expect(read.value.probes).toEqual({ host: "127.0.0.1", port: 9464 });
    expect(read.value.proxmox?.files).toEqual(files);
    expect(read.value.proxmox?.vmids).toEqual(vmids);
    expect(read.value.proxmox?.macPrefix).toBe("02:72:64");
    expect(read.value.proxmox?.memory).toBe(false);
    expect(read.value.profile).toBe("daemon");
  });

  it("reads the settings of two dispatchers for one repository: the peers and the time after", () => {
    const settings = { format: "dispatch-settings/1", prefix: "rdb", capacity: 2, sizes: ["small"], standard: "small", peers: ["rda"], after: 30 };
    const proxmox = { ...(doc()["proxmox"] as object), vmids: { low: 9101, high: 9199 } };
    const read = parseProgram(doc({ settings, proxmox }));
    expect(read.ok ? [] : read.problems).toEqual([]);
    expect(read.ok && read.value.settings).toEqual({ prefix: "rdb", capacity: 2, sizes: ["small"], standard: "small", peers: ["rda"], after: 30 });
  });

  it("refuses peers with the Proxmox provider and no range of VMIDs, and takes them with the folder provider", () => {
    const settings = { format: "dispatch-settings/1", prefix: "rdb", capacity: 2, sizes: ["small"], standard: "small", peers: ["rda"] };
    const read = parseProgram(doc({ settings }));
    expect(read.ok ? [] : read.problems).toEqual(["The settings have the field peers, but there is no field proxmox.vmids. Give each dispatcher its own range of VMIDs."]);
    expect(parseProgram(doc({ ...FOLDER, settings })).ok).toBe(true);
    expect(parseProgram(doc({ settings: { ...settings, peers: [] } })).ok).toBe(true);
  });

  it("reads a document with the folder provider and a Windows path of the root", () => {
    const read = parseProgram(doc(FOLDER));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.proxmox).toBeNull();
    expect(read.value.folder).toEqual({ root: "/run/runner-dispatch/folders" });
    const windows = parseProgram(doc({ proxmox: undefined, folder: { root: "D:\\runners" } }));
    expect(windows.ok && windows.value.folder).toEqual({ root: "D:\\runners" });
    const proxmox = parseProgram(doc());
    expect(proxmox.ok && proxmox.value.folder).toBeNull();
  });

  const APP = { owner: "Octo", app: 12, installation: 34, key: "/run/credentials/rd.service/app.pem" };

  it("reads an App for each owner, and needs the token of the environment only for an owner with no App", () => {
    const rules = { ...(doc()["rules"] as object), repositories: [REPO, "hexa/tool"] };
    const hexa = { owner: "hexa", app: 12, installation: 35, key: "C:\\keys\\app.pem" };
    const one = programOf({ rules, github: { apps: [APP] } });
    expect(one.github.apps).toEqual([APP]);
    expect(needsGitHubToken(one)).toBe(true);
    const two = programOf({ rules, github: { apps: [APP, hexa] } });
    expect(two.github.apps).toEqual([APP, hexa]);
    expect(needsGitHubToken(two)).toBe(false);
    expect(needsGitHubToken(programOf({ github: { organization: "hexa", runnerGroup: 3, apps: [APP] } }))).toBe(true);
  });

  it("does not show a key that is in the place of its path", () => {
    const problems = problemsOf(doc({ github: { apps: [{ ...APP, key: "-----BEGIN RSA PRIVATE KEY----- MIIEsecret" }] } }));
    expect(problems).toEqual(["The field github.apps[0].key is not the absolute path of the key file."]);
  });

  const bad: readonly (readonly [string, unknown, string])[] = [
    ["Apps that are not a list", doc({ github: { apps: APP } }), `The field github.apps is not a list of 1 to ${String(MAX_APPS)} Apps.`],
    ["an empty list of Apps", doc({ github: { apps: [] } }), "The field github.apps is not a list of 1 to"],
    ["too many Apps", doc({ github: { apps: Array.from({ length: MAX_APPS + 1 }, () => APP) } }), "The field github.apps is not a list of 1 to"],
    ["an App that is not an object", doc({ github: { apps: ["12"] } }), "The field github.apps[0] is not an object."],
    ["an unknown field of an App", doc({ github: { apps: [{ ...APP, token: "x" }] } }), 'The field github.apps[0] has the unknown field "token".'],
    ["an owner that is not a name", doc({ github: { apps: [{ ...APP, owner: "octo/app" }] } }), "The field github.apps[0].owner is not a name of GitHub."],
    ["an id of an App that is a text", doc({ github: { apps: [{ ...APP, app: "12" }] } }), "The field github.apps[0].app is not the id of an App: a whole number from 1."],
    ["an id of an installation of 0", doc({ github: { apps: [{ ...APP, installation: 0 }] } }), "The field github.apps[0].installation is not the id of an installation: a whole number from 1."],
    ["a relative path of a key", doc({ github: { apps: [{ ...APP, key: "app.pem" }] } }), "The field github.apps[0].key is not the absolute path of the key file."],
    ["two Apps for one owner", doc({ github: { apps: [APP, { ...APP, owner: "octo", installation: 35 }] } }), "The field github.apps has two Apps for one owner."],
    ["an App for an owner that is not served", doc({ github: { apps: [{ ...APP, owner: "hexa" }] } }), "The field github.apps has an App for hexa, but the program serves no repository of hexa."],
    ["a value that is not an object", [], "The document is not an object."],
    ["another format", doc({ format: "dispatcher-program/2" }), 'The field format is not "dispatcher-program/1".'],
    ["an unknown field", doc({ token: "x" }), 'The document has the unknown field "token".'],
    ["trust rules with actors that are not a list", doc({ rules: { format: "trust-rules/1", repositories: [REPO], events: ["push"], actors: "octo" } }), "rules: The field actors is not a list."],
    ["times that are not a document", doc({ times: 10 }), "times: "],
    ["settings with another standard size", doc({ settings: { format: "dispatch-settings/1", prefix: "rd", capacity: 2, sizes: ["small"], standard: "large" } }), "settings: "],
    [
      "a relative path of the first list",
      doc({ settings: { format: "dispatch-settings/1", prefix: "rd", capacity: 2, sizes: ["small"], standard: "small", firstFile: "first" } }),
      "settings: The field firstFile is not an absolute path.",
    ],
    [
      "a peer with the prefix of the dispatcher",
      doc({ settings: { format: "dispatch-settings/1", prefix: "rd", capacity: 2, sizes: ["small"], standard: "small", peers: ["rd"] } }),
      'settings: The entry 0 of peers is the prefix of this dispatcher: "rd".',
    ],
    [
      "a negative time after",
      doc({ settings: { format: "dispatch-settings/1", prefix: "rd", capacity: 2, sizes: ["small"], standard: "small", after: -1 } }),
      "settings: The field after is not a whole number of seconds from 0",
    ],
    ["no loop", doc({ loop: undefined }), "The field loop is not an object."],
    ["a loop that breaks the time pass", doc({ loop: { sleep: 9, bound: 2, retry: 1, retryMax: 2, close: 0.5 } }), "loop: The longest time between two passes is 11 s."],
    ["an unknown field of the loop", doc({ loop: { sleep: 5, bound: 2, retry: 1, retryMax: 2, close: 0.5, jitter: 1 } }), 'The field loop has the unknown field "jitter".'],
    ["another profile", doc({ profile: "kubernetes" }), 'The field profile is not "local" or "daemon".'],
    ["a drain that is not a number", doc({ drain: "35" }), "The field drain is not a number above 0 and at most 60: a value of the type string."],
    ["a drain of 0", doc({ drain: 0 }), "The field drain is not a number above 0 and at most 60: 0."],
    ["a drain longer than the stop time of systemd allows", doc({ drain: 61 }), "The field drain is not a number above 0 and at most 60: 61."],
    ["a drain that is not more than the bound of a pass", doc({ drain: 2 }), "The field drain (2 s) is not more than the time loop.bound (2 s)."],
    ["a relative path of the stop file", doc({ stop: "stop" }), "The field stop is not an absolute path."],
    ["no field github", doc({ github: undefined }), "The field github is not an object."],
    ["an http URL of GitHub", doc({ github: { url: "http://ghe.example/api/v3" } }), "The field github.url is not an https URL with no query and no user."],
    ["a URL of GitHub with a user", doc({ github: { url: "https://user@ghe.example" } }), "The field github.url is not an https URL with no query and no user."],
    ["a bad organization", doc({ github: { organization: "-octo", runnerGroup: 3 } }), "The field github.organization is not a name of GitHub."],
    ["an organization with no runner group", doc({ github: { organization: "octo" } }), "The field github.runnerGroup is not a whole number from 1."],
    ["a runner group with no organization", doc({ github: { runnerGroup: 3 } }), "The field github.runnerGroup has no organization."],
    ["public repositories that are not true or false", doc({ github: { publicRepositories: "yes" } }), "The field github.publicRepositories is not true or false."],
    ["an unknown field of github", doc({ github: { token: "x" } }), 'The field github has the unknown field "token".'],
    ["no field proxmox", doc({ proxmox: "pve" }), "The field proxmox is not an object."],
    ["an http URL of Proxmox VE", doc({ proxmox: { url: "http://pve.example:8006", pool: "runners", sizes: {} } }), 'proxmox.url: The URL of Proxmox VE has the scheme "http:".'],
    ["a pool that is not a text", doc({ proxmox: { url: PVE, pool: 7, sizes: {} } }), "The field proxmox.pool is not a text."],
    ["sizes that are not an object", doc({ proxmox: { url: PVE, pool: "runners", sizes: [] } }), "The field proxmox.sizes is not an object."],
    ["files that are not an object", doc({ proxmox: { url: PVE, pool: "runners", sizes: {}, files: "/run" } }), "The field proxmox.files is not an object."],
    ["VMIDs that are not an object", doc({ proxmox: { url: PVE, pool: "runners", sizes: {}, vmids: "9001-9099" } }), "The field proxmox.vmids is not an object."],
    ["a memory field that is not true or false", doc({ proxmox: { url: PVE, pool: "runners", sizes: {}, memory: "no" } }), "The field proxmox.memory is not true or false."],
    ["a MAC prefix that is not a text", doc({ proxmox: { url: PVE, pool: "runners", sizes: {}, macPrefix: 2 } }), "The field proxmox.macPrefix is not a text."],
    ["a size of the settings with no template", doc({ proxmox: { url: PVE, pool: "runners", sizes: {} } }), "The size small of the settings has no template in the field proxmox.sizes."],
    ["no provider", doc({ proxmox: undefined }), "The document has no provider. Give the field proxmox or the field folder."],
    ["two providers", doc({ folder: { root: "/run/rd" } }), "The document has two providers. Give the field proxmox or the field folder, not the two."],
    ["a folder that is not an object", doc({ proxmox: undefined, folder: "/run/rd" }), "The field folder is not an object."],
    ["a relative root of the folders", doc({ proxmox: undefined, folder: { root: "folders" } }), "The field folder.root is not an absolute path."],
    ["an unknown field of the folder", doc({ proxmox: undefined, folder: { root: "/run/rd", mode: 448 } }), 'The field folder has the unknown field "mode".'],
    ["probes that are not an object", doc({ probes: 9464 }), "The field probes is not an object."],
    ["a port of the probes out of range", doc({ probes: { port: 70_000 } }), "The field probes.port is not a port from 1 to 65535."],
    ["a host of the probes with a space", doc({ probes: { port: 9464, host: "a b" } }), "The field probes.host is not a host name or an address."],
    ["a status that is not an object", doc({ status: 9465 }), "The field status is not an object."],
    ["a port of the status out of range", doc({ status: { port: 70_000 } }), "The field status.port is not a port from 0 to 65535."],
    ["a status with no port", doc({ status: {} }), "The field status.port is not a port from 0 to 65535."],
    ["a host of the status with a space", doc({ status: { port: 9465, host: "a b" } }), "The field status.host is not a host name or an address."],
    ["a status on each IPv4 interface", doc({ status: { port: 9465, host: "0.0.0.0" } }), "The field status.host takes each interface."],
    ["a status on each IPv6 interface", doc({ status: { port: 9465, host: "::" } }), "The field status.host takes each interface."],
    ["an unknown field of the status", doc({ status: { port: 9465, token: "x" } }), 'The field status has the unknown field "token".'],
    ["a status on the port of the probes", doc({ probes: { port: 9464 }, status: { port: 9464 } }), "The field status.port is the port of the probes: 9464."],
  ];
  for (const [name, value, wanted] of bad) {
    it(`gives a problem for ${name}`, () => {
      const problems = problemsOf(value);
      expect(problems.some((problem) => problem.startsWith(wanted))).toBe(true);
    });
  }

  it("reads the status host on the loopback address by default, and gives no status host for a document without the field", () => {
    expect(programOf().status).toBeNull();
    expect(programOf({ status: { port: 9465 } }).status).toEqual({ host: "127.0.0.1", port: 9465 });
    expect(programOf({ status: { host: "10.0.0.5", port: 9465 } }).status).toEqual({ host: "10.0.0.5", port: 9465 });
  });

  it("reads the drain of the profile, and gives no drain for a document without it", () => {
    expect(programOf({ drain: 35 }).drain).toBe(35);
    expect("drain" in programOf()).toBe(false);
  });

  it("gives each problem of a document together", () => {
    expect(problemsOf(doc({ format: "x", profile: "x", stop: "x" }))).toEqual([
      'The field format is not "dispatcher-program/1".',
      'The field profile is not "local" or "daemon".',
      "The field stop is not an absolute path.",
    ]);
  });
});

describe("readSecrets", () => {
  const env = (github: string | undefined, proxmox: string | undefined) => ({ [SECRET_VARIABLES.github]: github, [SECRET_VARIABLES.proxmox]: proxmox });

  it("reads the two secrets", () => {
    expect(readSecrets(env(GITHUB_TOKEN, PROXMOX_TOKEN))).toEqual({ ok: true, value: SECRETS });
  });

  it("names each variable that is not set", () => {
    expect(readSecrets(env(undefined, ""))).toEqual({
      ok: false,
      problems: ["The variable RUNNER_DISPATCH_GITHUB_TOKEN is not set.", "The variable RUNNER_DISPATCH_PROXMOX_TOKEN is not set."],
    });
  });

  it("refuses a value of the wrong form, and no problem has the value", () => {
    const github = "ghp_secret with a space";
    const proxmox = "secret-with-no-user";
    const read = readSecrets(env(github, proxmox));
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.problems).toEqual([
      "The variable RUNNER_DISPATCH_GITHUB_TOKEN is not a token: it has a space, a line break or a character that is not ASCII.",
      "The variable RUNNER_DISPATCH_PROXMOX_TOKEN is not of the form USER@REALM!TOKENID=SECRET.",
    ]);
    expect(read.problems.join(" ")).not.toContain("secret");
  });

  it("reads only the token of GitHub for a program that does not need the token of Proxmox VE", () => {
    expect(readSecrets(env(GITHUB_TOKEN, undefined), { proxmox: false })).toEqual({ ok: true, value: { github: GITHUB_TOKEN, proxmox: null } });
    expect(readSecrets(env(GITHUB_TOKEN, "a-bad-proxmox-value"), { proxmox: false })).toEqual({ ok: true, value: { github: GITHUB_TOKEN, proxmox: null } });
    expect(readSecrets(env(undefined, PROXMOX_TOKEN), { proxmox: false })).toEqual({ ok: false, problems: ["The variable RUNNER_DISPATCH_GITHUB_TOKEN is not set."] });
  });
});

describe("livenessUrl", () => {
  it("gives the URL of the probe, with the loopback address for an address of each interface", () => {
    expect(livenessUrl({ host: "127.0.0.1", port: 9464 })).toBe("http://127.0.0.1:9464/liveness");
    expect(livenessUrl({ host: "0.0.0.0", port: 9464 })).toBe("http://127.0.0.1:9464/liveness");
    expect(livenessUrl({ host: "::", port: 9464 })).toBe("http://[::1]:9464/liveness");
    expect(livenessUrl({ host: "runner-host", port: 1 })).toBe("http://runner-host:1/liveness");
  });
});

/** This function gives the ports of a test, with a list of the log lines. */
const portsOf = (api: GitHubApi<AbortSignal>, transport: ProxmoxTransport<AbortSignal>, stop = false) => {
  const lines: LogLine[] = [];
  const opened: { url: string; token: string }[] = [];
  const roots: string[] = [];
  const folders = fakeFolders();
  const ports: ProgramPorts = {
    github: (options) => {
      opened.push({ url: options.url, token: options.token });
      return api;
    },
    proxmox: () => transport,
    folders: (root) => {
      roots.push(root);
      return folders.store;
    },
    exists: () => Promise.resolve(stop),
    firstList: () => Promise.reject(new Error("The test reads no first list.")),
    slotGrant: () => Promise.reject(new Error("The test reads no grant.")),
    ...NO_APPS,
    log: (line) => lines.push(line),
    signal: new AbortController().signal,
  };
  return { ports, lines, opened, roots, folders };
};


describe("prepareProgram", () => {
  it("checks the runner group before each other part, then declares the service and finds no violated rule", async () => {
    const github = groupApi();
    const at = portsOf(github.api, noProxmox);
    const prepared = await prepareProgram(programOf(ORGANIZATION), SECRETS, at.ports);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.group).toEqual({ pass: true, problems: [] });
    expect(prepared.value.findings.filter((finding) => finding.verdict === "violated")).toEqual([]);
    expect(at.opened).toEqual([{ url: GITHUB_API_URL, token: GITHUB_TOKEN }]);
    expect(github.requests.map((request) => request.path)).toEqual(["/orgs/octo/actions/runner-groups/3", "/orgs/octo/actions/runner-groups/3/repositories"]);
    expect(at.lines.map((line) => line.event)).toEqual(["runner-group", "declaration"]);
  });

  it("refuses a runner group that admits each repository, and declares nothing", async () => {
    const github = groupApi({ visibility: "all" });
    const at = portsOf(github.api, noProxmox);
    expect(await prepareProgram(programOf(ORGANIZATION), SECRETS, at.ports)).toEqual({
      ok: false,
      problems: ["The runner group 3: The group admits each repository of the organization."],
    });
    expect(at.lines.map((line) => line.event)).toEqual(["runner-group"]);
  });

  it("refuses a runner group that admits a repository that the program does not serve", async () => {
    const github = groupApi({}, [REPO, "octo/secret"]);
    const prepared = await prepareProgram(programOf(ORGANIZATION), SECRETS, portsOf(github.api, noProxmox).ports);
    expect(prepared).toEqual({ ok: false, problems: ['The runner group 3: The group admits the repository "octo/secret", and the dispatcher does not serve it.'] });
  });

  it("sends no request without an organization", async () => {
    const github = groupApi();
    const at = portsOf(github.api, noProxmox);
    const prepared = await prepareProgram(programOf(), SECRETS, at.ports);
    expect(prepared.ok && prepared.value.group).toBeNull();
    expect(github.requests).toEqual([]);
    expect(at.lines.map((line) => line.event)).toEqual(["declaration"]);
  });

  it("refuses a declaration that lint() finds violated: a bound of a pass that the drain of the profile can cut", async () => {
    const at = portsOf(groupApi().api, noProxmox);
    const prepared = await prepareProgram(programOf({ loop: { sleep: 1, bound: 4, retry: 1, retryMax: 2, close: 0.5 } }), SECRETS, at.ports);
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.problems.length).toBe(1);
    expect(prepared.problems).toEqual([`The declaration violates the rule ${UNIT_BOUND_RULE} at passes.`]);
    const declared = at.lines.find((line) => line.event === "declaration");
    expect(declared?.event === "declaration" && declared.findings.some((finding) => finding.verdict === "violated")).toBe(true);
  });

  // A pass that reads the list of GitHub and asks for a machine can take more than 4 s on a slow day.
  // The field drain gives such a pass a longer bound, and lint() then finds no rule violated.
  const LONG_PASS = {
    profile: "daemon",
    times: { format: "machine-times/1", make: 300, register: 300, idle: 300, job: 21600, retry: 5, retryMax: 60, pass: 60 },
    loop: { sleep: 20, bound: 30, retry: 2, retryMax: 10, close: 0.5 },
  };

  it("refuses a bound of 30 s with the drain of the profile, and prepares it with a drain of 35 s", async () => {
    const cut = await prepareProgram(programOf(LONG_PASS), SECRETS, portsOf(groupApi().api, noProxmox).ports);
    expect(cut).toEqual({ ok: false, problems: [`The declaration violates the rule ${UNIT_BOUND_RULE} at passes.`] });
    const at = portsOf(groupApi().api, noProxmox);
    const prepared = await prepareProgram(programOf({ ...LONG_PASS, drain: 35 }), SECRETS, at.ports);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.findings.filter((finding) => finding.verdict === "violated")).toEqual([]);
    expect(prepared.value.findings.find((finding) => finding.rule === UNIT_BOUND_RULE)?.verdict).toBe("holds");
  });

  it("gives a range of VMIDs that the provider refuses as a problem", async () => {
    const program = programOf({ proxmox: { url: PVE, pool: "runners", sizes: { small: { node: "pve1", template: 9000 } }, vmids: { low: 9000, high: 9099 } } });
    const prepared = await prepareProgram(program, SECRETS, portsOf(groupApi().api, noProxmox).ports);
    expect(prepared.ok ? [] : prepared.problems).toEqual([expect.stringMatching(/range of the field vmids/)]);
  });

  it("gives a MAC prefix that the provider refuses as a problem", async () => {
    const program = programOf({ proxmox: { url: PVE, pool: "runners", sizes: { small: { node: "pve1", template: 9000 } }, macPrefix: "03:72:64" } });
    const prepared = await prepareProgram(program, SECRETS, portsOf(groupApi().api, noProxmox).ports);
    expect(prepared.ok ? [] : prepared.problems).toEqual([expect.stringMatching(/macPrefix/)]);
  });

  it("gives a template that the provider refuses as a problem", async () => {
    const program = programOf({ proxmox: { url: PVE, pool: "runners", sizes: { small: { node: "pve1", template: 0 } } } });
    const prepared = await prepareProgram(program, SECRETS, portsOf(groupApi().api, noProxmox).ports);
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.problems.length).toBe(1);
    expect(prepared.problems[0]).toMatch(/template/);
  });

  it("prepares the program of the README with no finding violated", async () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const block = /## The program[\s\S]*?```json\r?\n([\s\S]*?)```/.exec(readme)?.[1];
    expect(block).toBeDefined();
    const read = parseProgram(JSON.parse(block ?? "null"));
    expect(read.ok ? [] : read.problems).toEqual([]);
    if (!read.ok) return;
    const prepared = await prepareProgram(read.value, SECRETS, portsOf(groupApi().api, noProxmox).ports);
    expect(prepared.ok ? [] : prepared.problems).toEqual([]);
  });

  it("prepares the two programs of the README for one repository, with different prefixes and ranges of VMIDs", async () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const section = /## Two dispatchers for one repository[\s\S]*?\n## /.exec(readme)?.[0] ?? "";
    const programs = [...section.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((block) => {
      const read = parseProgram(JSON.parse(block[1] ?? "null"));
      if (!read.ok) throw new Error(read.problems.join(" "));
      return read.value;
    });
    for (const program of programs) {
      const prepared = await prepareProgram(program, SECRETS, portsOf(groupApi().api, noProxmox).ports);
      expect(prepared.ok ? [] : prepared.problems).toEqual([]);
    }
    const [first, second] = programs;
    expect(programs).toHaveLength(2);
    expect([first?.settings.peers, second?.settings.peers]).toEqual([[second?.settings.prefix], [first?.settings.prefix]]);
    expect(first?.settings.after).toBeUndefined();
    expect(second?.settings.after).toBeGreaterThan(first?.times.pass ?? Number.POSITIVE_INFINITY);
    expect(first?.proxmox?.pool).not.toBe(second?.proxmox?.pool);
    expect(first?.proxmox?.url).not.toBe(second?.proxmox?.url);
    expect(first?.proxmox?.vmids?.high).toBeLessThan(second?.proxmox?.vmids?.low ?? 0);
  });

  it("prepares a program with the folder provider and no token of Proxmox VE, and gives the parts of a round", async () => {
    const at = portsOf(groupApi().api, noProxmox);
    const prepared = await prepareProgram(programOf(FOLDER), { github: GITHUB_TOKEN, proxmox: null }, at.ports);
    expect(prepared.ok ? [] : prepared.problems).toEqual([]);
    if (!prepared.ok) return;
    expect(at.roots).toEqual(["/run/runner-dispatch/folders"]);
    expect(prepared.value.parts.rules).toEqual(programOf(FOLDER).rules);
    expect(await prepared.value.parts.provider.machines(new AbortController().signal)).toEqual([]);
  });

  it("refuses a program with the Proxmox provider and no token of Proxmox VE", async () => {
    const prepared = await prepareProgram(programOf(), { github: GITHUB_TOKEN, proxmox: null }, portsOf(groupApi().api, noProxmox).ports);
    expect(prepared).toEqual({ ok: false, problems: [`The variable ${SECRET_VARIABLES.proxmox} is not set.`] });
  });

  it("throws when GitHub gives no answer to the check of the runner group, and the error has no token", async () => {
    const api: GitHubApi<AbortSignal> = { request: () => Promise.reject(new Error("The network is down.")) };
    await expect(prepareProgram(programOf(ORGANIZATION), SECRETS, portsOf(api, noProxmox).ports)).rejects.toThrow("The network is down.");
  });
});

/** This record is a program that runs on a fake world, a fake GitHub and a fake Proxmox VE. */
interface Run {
  readonly clock: FakeClock;
  readonly world: FakeWorld;
  readonly pve: FakeProxmox;
  readonly lines: LogLine[];
  readonly life: Lifecycle;
  /** This field is the status host of the program, or `null` for a program with no field `status`. */
  readonly status: ProcedureHost | null;
  advance(ms: number): Promise<void>;
}

/** This function gives the result of `work` and the ports that the servers of this process get while it runs. Node.js tells each listen on a channel. */
const portsOfListen = async <T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly ports: readonly number[] }> => {
  const ports: number[] = [];
  const heard = (message: unknown): void => {
    const address = (message as { readonly server: Server }).server.address();
    if (typeof address === "object" && address !== null) ports.push(address.port);
  };
  const { asyncEnd } = tracingChannel("net.server.listen");
  asyncEnd.subscribe(heard);
  try {
    return { value: await work(), ports };
  } finally {
    asyncEnd.unsubscribe(heard);
  }
};

/** This function runs a program. The fields of `fixed` replace the fields of the program after the parse of its document. */
const runOn = async (over: Record<string, unknown> = {}, fixed: Partial<Program> = {}): Promise<Run> => {
  const clock = fakeClock(0);
  const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
  const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
  const at = portsOf(fakeGitHubApi(world).api as GitHubApi<AbortSignal>, wireOf(pve.api));
  const process = fakeProcess({ clock });
  const ports: ProgramPorts = { ...at.ports, clock, process, random: () => 0, suffix: countingSuffix() };
  const prepared = await prepareProgram({ ...programOf(over), ...fixed }, SECRETS, ports);
  if (!prepared.ok) throw new Error(prepared.problems.join(" "));
  let ended = false;
  const started = runProgram(prepared.value, ports).finally(() => {
    ended = true;
  });
  for (let step = 0; step < 50 && !ended; step += 1) {
    await clock.advance(0);
    await settle();
  }
  const life = await started;
  return {
    clock,
    world,
    pve,
    lines: at.lines,
    life,
    status: prepared.value.status,
    async advance(ms: number): Promise<void> {
      for (let moved = 0; moved < ms; moved += 500) {
        await clock.advance(500);
        pve.tick();
        await settle();
      }
    },
  };
};

describe("a program on fakes", () => {
  it("makes a machine on Proxmox VE for a job, gives it the configuration, logs no secret, and ends with the exit code 0", async () => {
    const run = await runOn();
    expect(run.life.health.probe("liveness").status).toBe(200);
    run.world.addRun(
      { repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" },
      [{ labels: ["run-100-1"], duration: 4000 }],
    );
    await run.advance(30_000);

    const clones = run.pve.requests.filter((request) => request.method === "POST" && request.path.endsWith("/clone"));
    expect(clones.length).toBe(1);
    const made = run.pve.vms().filter((vm) => !vm.template);
    expect(made.length).toBe(1);
    const secrets = run.world.secrets();
    expect(secrets.length).toBe(1);
    expect([...(made[0]?.files.values() ?? [])].some((content) => content.includes(secrets[0] ?? "-"))).toBe(true);

    const passes = run.lines.filter((line) => line.event === "pass");
    expect(passes.length).toBeGreaterThan(0);
    // The fake Proxmox VE starts no runner, so the job stays in the queue, and its record is not complete.
    expect(run.lines.filter((line) => line.event === "job-measure")).toEqual([]);
    // After the cancel, the view does not show the run. Thus the record of its job is complete, and it goes to the log.
    run.world.cancelRun({ repository: REPO, runId: 100, runAttempt: 1 });
    await run.advance(10_000);
    const measured = run.lines.filter((line) => line.event === "job-measure");
    expect(measured).toMatchObject([
      {
        record: { format: "job-measure/1", repository: REPO, runId: 100, runAttempt: 1, started: null, completed: { at: expect.any(Number) }, runner: null, last: "queued" },
        spans: { queue: null, run: null },
      },
    ]);
    // The command of the summary reads the same lines, as the command line writes them.
    const records = recordsOfLogs([run.lines.map((each) => JSON.stringify(each)).join("\n")]);
    expect(records).toMatchObject({ bad: 0, repeated: 0 });
    expect(records.jobs).toEqual(measured.map((each) => (each.event === "job-measure" ? each.record : null)));
    expect(records.machines.length).toBe(run.lines.filter((each) => each.event === "machine-measure").length);
    const logged = JSON.stringify(run.lines);
    for (const secret of [...secrets, GITHUB_TOKEN, PROXMOX_TOKEN, "0123-secret-of-proxmox"]) expect(logged).not.toContain(secret);

    const exit = run.life.shutdown("The test ended.");
    for (let step = 0; step < 200 && run.life.state !== "exited"; step += 1) await run.advance(100);
    expect(await exit).toBe(0);
  });

  it("gives the only machine to the run of the first list, and logs its counts and each new fault of the list", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const at = portsOf(fakeGitHubApi(world).api as GitHubApi<AbortSignal>, wireOf(pve.api));
    for (const runId of [100, 101]) {
      world.addRun({ repository: REPO, runId, runAttempt: 1, event: "push", headRepository: REPO, headBranch: `b${runId}`, actor: "octo", triggeringActor: "octo" }, [
        { labels: [`run-${runId}-1`], duration: 4000 },
      ]);
    }
    let text = `${REPO} branch:b101`;
    const paths: string[] = [];
    const firstList = (path: string): Promise<string> => (paths.push(path), Promise.resolve(text));
    const settings = { format: "dispatch-settings/1", prefix: "rd", capacity: 1, sizes: ["small"], standard: "small", firstFile: "/etc/runner-dispatch/first" };
    const prepared = await prepareProgram(programOf({ settings }), SECRETS, { ...at.ports, clock, firstList, suffix: countingSuffix() });
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const dispatcher = createDispatcher<AbortSignal>({ ...prepared.value.parts, now: () => clock.now(), suffix: countingSuffix() });
    const pass = async (): Promise<readonly LogLine[]> => {
      const before = at.lines.length;
      prepared.value.parts.onReport(await dispatcher.pass(new AbortController().signal));
      return at.lines.slice(before);
    };
    expect(await pass()).toMatchObject([{ event: "pass", report: { made: [{ runId: 101 }], first: { runs: 1, made: 1, total: 1, bad: 0, error: null } } }]);
    expect(paths).toEqual(["/etc/runner-dispatch/first"]);
    // Passes follow until a pass changes nothing: the log then has no line. A new bad line gives one line, and only one.
    for (let turn = 0; turn < 5; turn += 1) await pass();
    expect(await pass()).toEqual([]);
    text = `${REPO} branch:b101\nbad`;
    expect(await pass()).toMatchObject([{ event: "pass", report: { made: [], failures: [], first: { made: 0, total: 1, bad: 1 } } }]);
    expect(await pass()).toEqual([]);
  });

  it("logs the count of the jobs that a peer covers and that wait for the time after, at each change only", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const at = portsOf(fakeGitHubApi(world).api as GitHubApi<AbortSignal>, wireOf(pve.api));
    world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [
      { labels: ["run-100-1"], duration: 4000 },
    ]);
    const settings = { format: "dispatch-settings/1", prefix: "rdb", capacity: 1, sizes: ["small"], standard: "small", peers: ["rda"], after: 30 };
    const proxmox = { ...(doc()["proxmox"] as object), vmids: { low: 9101, high: 9199 } };
    const prepared = await prepareProgram(programOf({ settings, proxmox }), SECRETS, { ...at.ports, clock, suffix: countingSuffix() });
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const dispatcher = createDispatcher<AbortSignal>({ ...prepared.value.parts, now: () => clock.now(), suffix: countingSuffix() });
    const signal = new AbortController().signal;
    const pass = async (): Promise<readonly LogLine[]> => {
      const before = at.lines.length;
      prepared.value.parts.onReport(await dispatcher.pass(signal));
      return at.lines.slice(before);
    };
    expect(await pass()).toMatchObject([
      { event: "peer-measure", record: { format: "peer-measure/1", at: 0, covered: 0, after: 1 } },
      { event: "pass", report: { made: [], waits: [{ jobs: 1, reason: "after" }], peers: { covered: 0, after: 1 } } },
    ]);
    expect(await pass()).toEqual([]);
    // The registration of the other dispatcher comes from the GitHub API with its labels.
    await world.source.register({ repository: REPO, name: "rda-100-1-00000000", labels: ["run-100-1", "small"] }, signal);
    expect(await pass()).toMatchObject([
      { event: "peer-measure", record: { covered: 1, after: 0 } },
      { event: "pass", report: { made: [], waits: [], removals: [], peers: { covered: 1, after: 0 } } },
    ]);
    expect(await pass()).toEqual([]);
  });

  it("logs a pass that holds back other runs of a merged request, with the same count of waits", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const at = portsOf(fakeGitHubApi(world).api as GitHubApi<AbortSignal>, wireOf(pve.api));
    for (const runId of [99, 100, 101, 102]) {
      world.addRun({ repository: REPO, runId, runAttempt: 1, event: "pull_request", headRepository: REPO, headBranch: `b${runId}`, actor: "octo", triggeringActor: "octo" }, [
        { labels: [`run-${runId}-1`], duration: 4000 },
      ]);
    }
    world.closeRequest(REPO, "b99");
    const rules = { format: "trust-rules/1", repositories: [REPO], events: ["pull_request"], actors: ["octo"] };
    const settings = { format: "dispatch-settings/1", prefix: "rd", capacity: 1, sizes: ["small"], standard: "small" };
    const prepared = await prepareProgram(programOf({ settings, rules }), SECRETS, { ...at.ports, clock, suffix: countingSuffix() });
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const dispatcher = createDispatcher<AbortSignal>({ ...prepared.value.parts, now: () => clock.now(), suffix: countingSuffix() });
    const pass = async (): Promise<readonly LogLine[]> => {
      const before = at.lines.length;
      prepared.value.parts.onReport(await dispatcher.pass(new AbortController().signal));
      return at.lines.slice(before);
    };
    const [first] = await pass();
    expect(first).toMatchObject({ event: "pass", report: { made: [{ runId: 100 }], waits: [{ run: { runId: 101 } }, { run: { runId: 102 } }, { run: { runId: 99 }, reason: "leftover" }] } });
    for (let turn = 0; turn < 5; turn += 1) await pass();
    expect(await pass()).toEqual([]);
    world.closeRequest(REPO, "b102");
    expect(await pass()).toMatchObject([
      { event: "pass", report: { made: [], waits: [{ run: { runId: 101 }, reason: "capacity" }, { run: { runId: 99 }, reason: "leftover" }, { run: { runId: 102 }, reason: "leftover" }] } },
    ]);
    expect(await pass()).toEqual([]);
  });

  it("logs each partial read of a list of runs with the count of such reads, and the pass does not fail", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const github = fakeGitHubApi(world).api as GitHubApi<AbortSignal>;
    const short: GitHubApi<AbortSignal> = {
      request: (request, signal) =>
        request.query["status"] === "queued" ? Promise.resolve({ status: 200, body: { total_count: 2, workflow_runs: [] } }) : github.request(request, signal),
    };
    const at = portsOf(short, wireOf(pve.api));
    const prepared = await prepareProgram(programOf(), SECRETS, { ...at.ports, clock });
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const { source } = prepared.value.parts;
    for (let pass = 0; pass < 2; pass += 1) expect((await source.view(REPO, [], new AbortController().signal)).runs).toEqual([]);
    const list = { repository: REPO, status: "queued", read: 0, count: 2, changed: false };
    expect(at.lines.filter((line) => line.event === "partial-run-list")).toEqual([
      { event: "partial-run-list", list: { ...list, total: 1 } },
      { event: "partial-run-list", list: { ...list, total: 2 } },
    ]);
  });

  it("logs each partial read of a list of jobs with the count of such reads, and the pass does not fail", async () => {
    const clock = fakeClock(0);
    const world = fakeWorld({ clock, times: { boot: 2000, connect: 1000, destroy: 500 } });
    world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [
      { labels: ["run-100-1"], duration: 4000 },
    ]);
    const pve = fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1", agent: true }] });
    const github = fakeGitHubApi(world).api as GitHubApi<AbortSignal>;
    const more: GitHubApi<AbortSignal> = {
      async request(request, signal) {
        const answer = await github.request(request, signal);
        return request.path.endsWith("/attempts/1/jobs") ? { ...answer, body: { ...(answer.body as object), total_count: 0 } } : answer;
      },
    };
    const at = portsOf(more, wireOf(pve.api));
    const prepared = await prepareProgram(programOf(), SECRETS, { ...at.ports, clock });
    if (!prepared.ok) throw new Error(prepared.problems.join(" "));
    const { source } = prepared.value.parts;
    for (let pass = 0; pass < 2; pass += 1) expect((await source.view(REPO, [], new AbortController().signal)).runs.map((run) => run.jobs.length)).toEqual([1]);
    const list = { repository: REPO, runId: 100, runAttempt: 1, read: 1, count: 0, changed: false };
    expect(at.lines.filter((line) => line.event === "partial-job-list")).toEqual([
      { event: "partial-job-list", list: { ...list, total: 1 } },
      { event: "partial-job-list", list: { ...list, total: 2 } },
    ]);
  });

  it("has no status host and no listener for a program with no field status", async () => {
    const run = await runOn();
    expect(run.status).toBeNull();
    const exit = run.life.shutdown("The test ended.");
    for (let step = 0; step < 200 && run.life.state !== "exited"; step += 1) await run.advance(100);
    expect(await exit).toBe(0);
  });

  it("serves the status of the dispatcher of the loop on its status host, and closes the listener at the shutdown", async () => {
    const run = await runOn({ status: { port: 0 } });
    const url = run.status?.info.endpoints().find((endpoint) => endpoint.type === "http")?.address;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api$/);
    const call = (): Promise<DispatchStatus> =>
      new Client({ transport: new HttpTransport({ baseUrl: url ?? "", timeout: ms(2_000) }) }).call<object, DispatchStatus>(pathToMethod([...STATUS_PATH]), {});
    run.world.addRun({ repository: REPO, runId: 100, runAttempt: 1, event: "push", headRepository: REPO, actor: "octo", triggeringActor: "octo" }, [
      { labels: ["run-100-1"], duration: 4000 },
    ]);
    await run.advance(10_000);
    const status = await call();
    expect(status.format).toBe(DISPATCH_STATUS_FORMAT);
    // A reader on another host compares this number with its record of the dispatcher.
    expect(status.capacity).toBe(2);
    expect(status.at).not.toBeNull();
    expect(status.runners.map((runner) => runner.run)).toEqual([{ repository: REPO, runId: 100, runAttempt: 1 }]);
    const exit = run.life.shutdown("The test ended.");
    // The listener closes its sockets in real time, and the cap of the phase is on the fake clock. Thus each step also waits 5 ms of real time.
    for (let step = 0; step < 200 && run.life.state !== "exited"; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await run.advance(100);
    }
    const code = await exit;
    expect(run.life.errors).toEqual([]);
    expect(code).toBe(0);
    await expect(call()).rejects.toThrow();
  });

  it("answers the liveness probe on the port of its probe server, and closes the port at the shutdown", async () => {
    // A document takes no probe port 0, because the caller of a probe must know the port. Thus the test gives port 0 after the parse.
    const { value: run, ports } = await portsOfListen(() => runOn({}, { probes: { host: "127.0.0.1", port: 0 } }));
    expect(ports).toHaveLength(1);
    const url = livenessUrl({ host: "127.0.0.1", port: ports[0] ?? 0 });
    expect(await probeOnce({ kind: "http", url }, 2000, nodeHostPorts())).toEqual({ ok: true });
    const exit = run.life.shutdown("The test ended.");
    for (let step = 0; step < 200 && run.life.state !== "exited"; step += 1) await run.advance(100);
    expect(await exit).toBe(0);
    expect((await probeOnce({ kind: "http", url }, 2000, nodeHostPorts())).ok).toBe(false);
  });
});
