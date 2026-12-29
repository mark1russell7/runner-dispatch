// The tests of the caches of the template (template-caches.ts). A stand-in guest answers the commands, and it keeps the
// words of each command.
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import * as fc from "fast-check";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { MACHINE_LAYOUT } from "./machine.ts";
import { cacheChecks, cacheEndSteps, cacheFiles, cacheProblems, cacheSetupSteps, DOCKER_PACKAGES, filledCaches, fillCaches, parseTemplateCaches, PNPM_DOWNLOAD, PNPM_STORE, TEMPLATE_CACHES_FORMAT } from "./template-caches.ts";
import type { CacheGuest, TemplateCaches } from "./template-caches.ts";
import { MACHINE_NODE } from "./template.ts";
import type { Argv, CommandResult, GuestStep } from "./template.ts";

const APP = "https://raw.example.com/octo/app/main/pnpm-lock.yaml";
const WEB = "https://raw.example.com/octo/web/main/pnpm-lock.yaml";
const NONE: TemplateCaches = { lockfiles: [], browsers: [], images: [] };
const ALL: TemplateCaches = { lockfiles: [APP, WEB], browsers: ["chromium"], images: ["postgres:18"], npmProxy: "http://10.0.0.2:4873", dockerMirror: "http://10.0.0.2:5000" };

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const cli = (folder: string): string => `${folder}/node_modules/.pnpm/playwright-core@1.65.1/node_modules/playwright-core/cli.js`;
const folderOf = (argv: Argv): string => argv[argv.indexOf("-C") + 1] ?? "";

/** This function gives a stand-in guest. Each command takes one second. */
const guestOf = (answer: (argv: Argv) => CommandResult = () => ok()) => {
  const calls: string[] = [];
  const lines: string[] = [];
  let clock = 0;
  const guest: CacheGuest = {
    run: async (argv) => {
      calls.push(argv.join(" "));
      clock += 1000;
      const result = answer(argv);
      return result.code === 0 && result.stdout === "" && argv.includes("find") ? ok(`${cli(folderOf(argv))}\n`) : result;
    },
    now: () => clock,
    log: (line) => lines.push(line),
  };
  return { guest, calls, lines };
};
const wordsOf = (steps: readonly GuestStep[]): string[] => steps.map((step) => (step.kind === "hash" ? `hash ${step.file}` : step.argv.join(" ")));

describe("the document of the caches", () => {
  it("gives the caches of a good document, and an empty list for a list that is not there", () => {
    expect(parseTemplateCaches({ format: TEMPLATE_CACHES_FORMAT, ...ALL })).toEqual({ ok: true, caches: ALL });
    expect(parseTemplateCaches({ format: TEMPLATE_CACHES_FORMAT })).toEqual({ ok: true, caches: NONE });
  });

  it("refuses each document that is not good, and names the field", () => {
    const table: readonly (readonly [Record<string, unknown>, RegExp])[] = [
      [{ format: "x" }, /format/],
      [{ lockfile: [APP] }, /lockfile/],
      [{ lockfiles: APP }, /lockfiles/],
      [{ lockfiles: ["http://raw.example.com/pnpm-lock.yaml"] }, /https/],
      [{ lockfiles: ["https://user:word@raw.example.com/pnpm-lock.yaml"] }, /password/],
      [{ lockfiles: [`${APP}?token=abc`] }, /query/],
      [{ lockfiles: [APP, APP] }, /two times/],
      [{ lockfiles: [APP], browsers: ["chrome"] }, /chrome/],
      [{ browsers: ["chromium"] }, /lockfile/],
      [{ images: ["--privileged"] }, /privileged/],
      [{ images: ["postgres 18"] }, /postgres/],
      [{ npmProxy: 1 }, /npmProxy/],
      [{ npmProxy: "http://user:word@10.0.0.2" }, /npmProxy/],
      [{ dockerMirror: "10.0.0.2:5000" }, /dockerMirror/],
      [{ dockerMirror: "http://10.0.0.2:5000/hub" }, /path/],
    ];
    for (const [change, reason] of table) {
      const reading = parseTemplateCaches({ format: TEMPLATE_CACHES_FORMAT, ...change });
      expect(reading.ok, JSON.stringify(change)).toBe(false);
      if (!reading.ok) expect(reading.problems.join(" "), JSON.stringify(change)).toMatch(reason);
    }
    for (const value of [null, [], "x"]) expect(parseTemplateCaches(value).ok).toBe(false);
  });

  it("does not show a URL with a secret in the problem", () => {
    expect(cacheProblems({ ...NONE, lockfiles: [`${APP}?token=abc`], npmProxy: "http://user:word@10.0.0.2" }).join(" ")).not.toMatch(/abc|word@/);
  });

  it("accepts no image that Docker reads as an option", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 20 }), (image) => {
        const good = cacheProblems({ ...NONE, images: [image] }).length === 0;
        if (good) expect(image).toMatch(/^[a-z0-9]\S*$/);
      }),
      { numRuns: 500, seed: 20261222 },
    );
  });
});

describe("the steps of the caches", () => {
  const files = cacheFiles(ALL, "/opt/actions-runner");
  const setup = cacheSetupSteps(ALL, files, "/staging");
  const end = cacheEndSteps(ALL);

  it("are none for a template with no cache", () => {
    expect([...cacheFiles(NONE, "/opt/actions-runner"), ...cacheSetupSteps(NONE, [], "/staging"), ...cacheEndSteps(NONE), ...cacheChecks(NONE)]).toEqual([]);
  });

  it("start no shell, and have a name each", () => {
    const steps = [...setup, ...end];
    expect(new Set(steps.map((step) => step.name)).size).toBe(steps.length);
    for (const words of wordsOf(steps)) expect(words).not.toMatch(/^(?:sh|bash|dash) /);
  });

  it("give the jobs the registry, the mirror and the store", () => {
    expect(files.map((file) => [file.target, file.content])).toEqual([
      ["/etc/docker/daemon.json", '{\n  "registry-mirrors": [\n    "http://10.0.0.2:5000"\n  ]\n}\n'],
      [`/home/${MACHINE_LAYOUT.user}/.npmrc`, "registry=http://10.0.0.2:4873/\n"],
      ["/opt/actions-runner/.env", `pnpm_config_store_dir=${PNPM_STORE}\n`],
    ]);
    // A job adds a line to its .npmrc, thus the file is of the user of the jobs.
    expect(wordsOf(setup)).toContain(`install -D -m 0644 -o ${MACHINE_LAYOUT.user} -g ${MACHINE_LAYOUT.user} /staging/npmrc /home/${MACHINE_LAYOUT.user}/.npmrc`);
  });

  it("write the settings of Docker before its install, because the install starts Docker", () => {
    const words = wordsOf(setup);
    const install = words.findIndex((word) => DOCKER_PACKAGES.every((name) => word.includes(` ${name}`)));
    expect(install).toBeGreaterThan(words.findIndex((word) => word.endsWith("/etc/docker/daemon.json")));
    expect(words.indexOf(`usermod -a -G docker ${MACHINE_LAYOUT.user}`)).toBeGreaterThan(install);
  });

  it("compare the hash of pnpm before its extract", () => {
    const words = wordsOf(setup);
    const hash = words.indexOf("hash /tmp/pnpm.tgz");
    expect(hash).toBeGreaterThan(words.findIndex((word) => word.includes(PNPM_DOWNLOAD.url)));
    expect(words.findIndex((word) => word.startsWith("tar "))).toBeGreaterThan(hash);
    expect(PNPM_DOWNLOAD.digest).toMatch(/^[0-9a-f]{128}$/);
    expect(PNPM_DOWNLOAD.url).toContain(PNPM_DOWNLOAD.version);
  });

  it("stop each process of the caches before a change of an owner, and follow no link", () => {
    const words = wordsOf(end);
    expect(words[0]).toBe("pkill -KILL -u runner-cache");
    const own = words.findIndex((word) => word.startsWith("chown "));
    expect(words[own]).toMatch(/^chown -R -h /);
    expect(words.findIndex((word) => word.startsWith("userdel "))).toBeGreaterThan(own);
  });
});

describe("fillCaches", () => {
  it("fills each cache as the user of the caches, with no script of a package", async () => {
    const { guest, calls } = guestOf();
    const results = await fillCaches(guest, ALL, MACHINE_NODE);
    expect(results.map(({ kind, name, filled, seconds }) => [kind, name, filled, seconds])).toEqual([
      ["packages", APP, true, 3],
      ["browsers", APP, true, 2],
      ["packages", WEB, true, 3],
      ["browsers", WEB, true, 2],
      ["image", "postgres:18", true, 1],
    ]);
    expect(calls.at(-1)).toBe("docker pull --quiet postgres:18");
    for (const call of calls.slice(0, -1)) expect(call).toMatch(/^runuser -u runner-cache -- env -C \S+ HOME=\S+ /);
    const fetches = calls.filter((call) => call.includes(" fetch "));
    expect(fetches).toHaveLength(2);
    for (const fetch of fetches) {
      expect(fetch).toContain(" --ignore-scripts ");
      expect(fetch).toContain(" --config.registry=http://10.0.0.2:4873/");
    }
    // Playwright deletes the browsers of a lockfile whose folder is gone. This variable stops that.
    expect(calls.filter((call) => call.endsWith(" install chromium")).every((call) => call.includes("PLAYWRIGHT_SKIP_BROWSER_GC=1") && call.includes(MACHINE_NODE))).toBe(true);
  });

  it("goes on after a cache that fails, and tells the reason", async () => {
    const { guest, lines } = guestOf((argv) => (argv.at(-1) === APP ? { code: 22, stdout: "", stderr: "curl: (22) 404" } : argv[0] === "docker" ? { code: 1, stdout: "", stderr: "toomanyrequests" } : ok()));
    const results = await fillCaches(guest, ALL, MACHINE_NODE);
    // The browsers of a lockfile with no packages do not start.
    expect(results.map(({ kind, name, filled }) => [kind, name, filled])).toEqual([["packages", APP, false], ["packages", WEB, true], ["browsers", WEB, true], ["image", "postgres:18", false]]);
    expect(results[0]?.problem).toContain("curl: (22) 404");
    expect(lines.join("\n")).toContain("toomanyrequests");
    expect(filledCaches(ALL, results)).toEqual({ ...ALL, lockfiles: [WEB], images: [] });
  });

  it("goes on when the guest agent stops the wait for a command", async () => {
    const { guest } = guestOf((argv) => {
      if (argv.includes("fetch")) throw new Error("The command runuser did not end in 1800 seconds in the VM 9000.");
      return ok();
    });
    const results = await fillCaches(guest, ALL, MACHINE_NODE);
    expect(results.map((result) => result.filled)).toEqual([false, false, true]);
    expect(filledCaches(ALL, results).browsers).toEqual([]);
  });

  it("tells a lockfile with no Playwright", async () => {
    const { guest } = guestOf((argv) => (argv.includes("find") ? ok("\n") : ok()));
    const results = await fillCaches(guest, { ...ALL, lockfiles: [APP], images: [] }, MACHINE_NODE);
    expect(results.at(-1)).toMatchObject({ kind: "browsers", filled: false, problem: "The lockfile has no Playwright." });
  });
});

describe("the spans of the caches", () => {
  const capture = captureTelemetry();
  const manager = new AsyncLocalStorageContextManager();
  let unregister = (): void => {};
  beforeEach(async () => {
    context.setGlobalContextManager(manager.enable());
    await capture.reset();
    unregister = capture.register();
  });
  afterEach(() => {
    unregister();
    manager.disable();
    context.disable();
  });
  afterAll(() => capture.shutdown());

  it("give one span for each cache, with the status ERROR for a cache that is not filled", async () => {
    const { guest } = guestOf((argv) => (argv[0] === "docker" ? { code: 1, stdout: "", stderr: "toomanyrequests" } : ok()));
    await fillCaches(guest, { ...ALL, lockfiles: [APP] }, MACHINE_NODE);
    const spans = (await capture.spans()).filter((span) => span.name === "runner_dispatch.cache");
    expect(spans.map((span) => [span.attributes["runner_dispatch.cache.kind"], span.attributes["runner_dispatch.cache.name"], span.status.code])).toEqual([
      ["packages", APP, SpanStatusCode.UNSET],
      ["browsers", APP, SpanStatusCode.UNSET],
      ["image", "postgres:18", SpanStatusCode.ERROR],
    ]);
  });
});

describe("the checks of the caches", () => {
  it("examine each part that the template must have", () => {
    expect(cacheChecks(ALL).map((check) => check.name)).toEqual([
      "the store of pnpm is of the user of the jobs",
      "the browsers of Playwright are of the user of the jobs",
      "Playwright installed a browser",
      "the user of the jobs can use Docker",
      "the image postgres:18 is there",
      "the clone reaches the npm registry of the local network",
      "the clone reaches the mirror of Docker Hub",
    ]);
  });
});
