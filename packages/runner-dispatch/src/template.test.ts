// The tests of the template of the one-job machines (template.ts). A stand-in node of Proxmox VE keeps its VMs, its
// storages and its files, and a stand-in guest answers the commands of the guest agent. The tests in machine.test.ts
// start the programs of a machine.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MACHINE_LAYOUT } from "./machine.ts";
import { CURRENT_TEMPLATE_TAG, MACHINE_FILES } from "./proxmox.ts";
import {
  BROWSER_TEST_PACKAGES,
  buildTemplate,
  CHROME_CHANNEL_PATH,
  GUEST_BROWSER,
  GUEST_FILES,
  GUEST_PACKAGES,
  GUEST_STAGING,
  guestCommand,
  installSteps,
  MACHINE_NODE,
  MACHINE_PROGRAM_NAMES,
  MACHINE_PROGRAMS,
  REFRESH_HOURS,
  refreshTemplate,
  runGuestSteps,
  SMOKE_CHECKS,
  smokeTemplate,
  TEMPLATE_DEFAULTS,
  TEMPLATE_DOWNLOADS,
  templateOptionProblems,
  userData,
  waitForAgent,
} from "./template.ts";
import type { Argv, CommandResult, GuestStep, TemplateCaches, TemplateHost } from "./template.ts";
import { cacheEndSteps, cacheFiles, PNPM_DOWNLOAD } from "./template-caches.ts";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = (file: string): string => readFileSync(join(pkg, file), "utf8");

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (code: number, stderr = "error"): CommandResult => ({ code, stdout: "", stderr });

/** This function gives the answer of `qm guest exec` for a command that ended. */
const exited = (result: CommandResult): CommandResult =>
  ok(JSON.stringify({ exitcode: result.code, exited: 1, "out-data": result.stdout, "err-data": result.stderr }));

/** This constant is the time of the stand-in node at its start, in seconds. */
const START = 1_800_000_000;

type Guest = (argv: Argv) => CommandResult;

/** This guest answers as a good build machine and a good clone. */
const goodGuest: Guest = (argv) => {
  const [command, ...args] = argv;
  if (command === "sha256sum" && args[0] === "/tmp/runner.tar.gz") return ok(`${TEMPLATE_DOWNLOADS.runner.digest}  ${args[0]}\n`);
  if (command === "sha512sum" && args[0] === "/tmp/runner-dispatch.tgz") return ok(`${TEMPLATE_DOWNLOADS.package.digest}  ${args[0]}\n`);
  if (command === "runuser") return ok(`${TEMPLATE_DOWNLOADS.runner.version}\n`);
  if (command === "id") return fail(1, "no such user");
  if (command === "stat") return ok(`root:${MACHINE_LAYOUT.user}:750\n`);
  if (command === "systemctl" && args[0] === "is-enabled" && args.includes("ssh.service")) return ok("masked\n");
  if (command === "systemctl" && args[0] === "is-active" && args.includes("ssh.service")) return fail(3, "");
  return ok();
};

interface Vm {
  template: boolean;
  running: boolean;
  pings: number;
  /** This field has the tags of the VM, with a semicolon between two. */
  tags?: string;
  /** This field is the time of the VM, in seconds. */
  built?: number;
  /** This field is `true` while a linked clone uses the disk of the template. */
  linked?: boolean;
}

/** This record is a stand-in node of Proxmox VE. */
interface FakeNode {
  readonly host: TemplateHost;
  readonly calls: { argv: Argv; input?: string }[];
  readonly guestCalls: { vmid: number; argv: Argv; limit: number }[];
  readonly vms: Map<number, Vm>;
  readonly files: Map<string, string>;
  readonly content: Map<string, string>;
  readonly lines: string[];
  clock: number;
}

/** This function gives a stand-in node. The guest agent of a VM answers after `agentAfter` pings. */
function fakeNode(settings: { guest?: Guest; agentAfter?: number; imageDigest?: string; content?: string } = {}): FakeNode {
  const guest = settings.guest ?? goodGuest;
  const agentAfter = settings.agentAfter ?? 2;
  const image = TEMPLATE_DOWNLOADS.image;
  const node: Omit<FakeNode, "host"> = {
    calls: [],
    guestCalls: [],
    vms: new Map(),
    files: new Map(),
    content: new Map([
      ["local", settings.content ?? "iso,vztmpl,backup"],
      ["local-lvm", "images,rootdir"],
    ]),
    lines: [],
    clock: 0,
  };
  const vm = (id: string | undefined): Vm | undefined => node.vms.get(Number(id));
  const respond = (argv: Argv, input?: string): CommandResult => {
    const [command, ...args] = argv;
    const word = args.join(" ");
    if (command === "qm") {
      const [verb, first, second] = args;
      const id = verb === "disk" ? second : first;
      const target = vm(id);
      switch (verb) {
        case "status":
          return target === undefined ? fail(2, "Configuration file does not exist") : ok(`status: ${target.running ? "running" : "stopped"}\n`);
        case "config":
          return target === undefined ? fail(2, "Configuration file does not exist") : ok(`meta: creation-qemu=10.1.2,ctime=${target.built ?? 0}\nname: x\n${target.tags === undefined ? "" : `tags: ${target.tags}\n`}${target.template ? "template: 1\n" : ""}`);
        case "create":
          node.vms.set(Number(id), { template: false, running: false, pings: 0, tags: args[args.indexOf("--tags") + 1] ?? "", built: START + node.clock / 1000 });
          return ok();
        case "clone":
          node.vms.set(Number(args[2]), { template: false, running: false, pings: 0 });
          return ok();
        case "start":
          if (target === undefined) return fail(2);
          target.running = true;
          return ok();
        case "shutdown":
        case "stop":
          if (target === undefined) return fail(2);
          target.running = false;
          return ok();
        case "destroy":
          if (target?.linked === true) return fail(255, `base volume 'local-lvm:base-${id ?? ""}-disk-0' is still in use by linked cloned`);
          return node.vms.delete(Number(id)) ? ok() : fail(2);
        case "template":
          if (target === undefined) return fail(2);
          target.template = true;
          return ok();
        case "set":
          if (target !== undefined && args[2] === "--tags") target.tags = args[3] ?? "";
          return target === undefined ? fail(2) : ok();
        case "disk":
          return target === undefined ? fail(2) : ok();
        case "guest": {
          const vmid = Number(args[2]);
          const running = node.vms.get(vmid);
          if (args[1] === "cmd") {
            if (running?.running !== true) return fail(2, "VM is not running");
            running.pings += 1;
            return running.pings > agentAfter ? ok() : fail(2, "QEMU guest agent is not running");
          }
          const at = args.indexOf("--");
          const inner = args.slice(at + 1) as unknown as Argv;
          node.guestCalls.push({ vmid, argv: inner, limit: Number(args[4]) });
          return exited(guest(inner));
        }
      }
      return fail(1, `qm ${word}`);
    }
    if (command === "pvesm" && args[0] === "status") {
      const rows = [...node.content].filter(([, list]) => list.split(",").includes("snippets")).map(([name]) => `${name} dir active 1 1 1 1%`);
      return ok(["Name Type Status Total Used Available %", ...rows].join("\n"));
    }
    if (command === "pvesm" && args[0] === "set") {
      node.content.set(args[1] ?? "", args[3] ?? "");
      return ok();
    }
    if (command === "pvesm" && args[0] === "path") return ok(`/var/lib/vz/snippets/${(args[1] ?? "").split("/").pop() ?? ""}\n`);
    if (command === "pvesh" && args[1] === "/cluster/nextid") {
      if (args[2] !== "--vmid") return ok('"101"\n');
      const asked = Number(args[3]);
      return node.vms.has(asked) ? fail(255, `VM ${asked} already exists`) : ok(`"${asked}"\n`);
    }
    if (command === "pvesh" && args[1]?.startsWith("/storage/") === true) {
      return ok(JSON.stringify({ storage: args[1].slice(9), content: node.content.get(args[1].slice(9)) ?? "" }));
    }
    if (command === "sha512sum" || command === "sha256sum") {
      const digest = node.files.get(args[0] ?? "");
      return digest === undefined ? fail(1, "No such file") : ok(`${digest}  ${args[0]}\n`);
    }
    if (command === "curl") {
      const out = args[args.indexOf("-o") + 1] ?? "";
      node.files.set(out, settings.imageDigest ?? image.digest);
      return ok();
    }
    if (command === "mv") {
      const value = node.files.get(args[0] ?? "");
      if (value === undefined) return fail(1);
      node.files.delete(args[0] ?? "");
      node.files.set(args[1] ?? "", value);
      return ok();
    }
    if (command === "dd") {
      node.files.set((args[0] ?? "").slice(3), input ?? "");
      return ok();
    }
    if (command === "rm") {
      node.files.delete(args[1] ?? "");
      return ok();
    }
    if (command === "mkdir") return ok();
    if (command === "date") return ok(`${START + Math.floor(node.clock / 1000)}\n`);
    return fail(127, `${command} is not on the node`);
  };
  const full = node as FakeNode;
  Object.assign(full, {
    host: {
      run: async (argv: Argv, input?: string) => {
        full.calls.push(input === undefined ? { argv } : { argv, input });
        return respond(argv, input);
      },
      now: () => full.clock,
      wait: async (milliseconds: number) => {
        full.clock += milliseconds;
      },
      log: (line: string) => full.lines.push(line),
    } satisfies TemplateHost,
  });
  return full;
}

const qmVerbs = (node: FakeNode): string[] => node.calls.filter((call) => call.argv[0] === "qm" && call.argv[1] !== "guest").map((call) => call.argv[1] ?? "");

describe("the files of the guest", () => {
  const file = (name: string): string => GUEST_FILES.find((entry) => entry.name === name)?.content ?? "";

  it("use the paths of the provider and of the layout of a machine", () => {
    expect(dirname(MACHINE_FILES.configuration)).toBe("/run/runner-dispatch");
    expect(file("runner-dispatch.path")).toContain(`PathExists=${MACHINE_FILES.configuration}`);
    expect(file("runner-dispatch.tmpfiles").trim()).toBe(`d ${dirname(MACHINE_LAYOUT.started)} 0750 root ${MACHINE_LAYOUT.user} -`);
    expect(MACHINE_NODE).toBe(`${dirname(MACHINE_LAYOUT.runner)}/externals/node24/bin/node`);
    expect(GUEST_FILES.find((entry) => entry.name === "job-started.sh")).toMatchObject({ target: MACHINE_LAYOUT.hook, mode: "0755" });
  });

  it("start each program of the package with the Node.js of the runner program", () => {
    expect(file("job-started.sh")).toContain(`exec ${MACHINE_NODE} ${MACHINE_PROGRAMS}/job-started.js ${MACHINE_FILES.check}\n`);
    expect(file("job-started.sh").startsWith("#!/bin/sh\n")).toBe(true);
    expect(file("runner-dispatch.service")).toContain(`ExecStart=${MACHINE_NODE} ${MACHINE_PROGRAMS}/start-runner.js\n`);
    expect(file("runner-dispatch-idle.service")).toContain(`ExecStart=${MACHINE_NODE} ${MACHINE_PROGRAMS}/idle-stop.js\n`);
  });

  it("stop the machine after its job, also after a failure or a time limit", () => {
    const service = file("runner-dispatch.service");
    expect(service).toContain("ExecStopPost=/usr/bin/systemctl poweroff --no-block");
    expect(service).toMatch(/^RuntimeMaxSec=\d+h$/m);
    expect(file("runner-dispatch-idle.timer")).toMatch(/^OnBootSec=\d+min$/m);
  });

  it("have one name and one target each", () => {
    expect(new Set(GUEST_FILES.map((entry) => entry.name)).size).toBe(GUEST_FILES.length);
    expect(new Set(GUEST_FILES.map((entry) => entry.target)).size).toBe(GUEST_FILES.length);
    for (const entry of GUEST_FILES) {
      expect(entry.name, entry.name).toMatch(/^[A-Za-z0-9._-]+$/);
      expect(entry.target.startsWith("/"), entry.target).toBe(true);
      expect(entry.content.endsWith("\n"), entry.name).toBe(true);
    }
  });
});

describe("the programs of a machine", () => {
  it("are entries of the build", () => {
    const build = source("tsdown.config.ts");
    for (const program of MACHINE_PROGRAM_NAMES) expect(build, program).toContain(`"src/cli/${program}.ts"`);
  });

  // The install puts the package on the machine with no node_modules folder. Thus a program that imports a package
  // fails at the start of the job. This gate follows each import of the source of the three programs.
  it("import only modules of Node.js and of this package", () => {
    const seen = new Set<string>();
    const outside = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gm)) {
        const specifier = match[1] ?? match[2] ?? "";
        if (specifier.startsWith(".")) walk(resolve(dirname(file), specifier));
        else if (!specifier.startsWith("node:")) outside.add(`${specifier} (in ${file})`);
      }
    };
    for (const program of MACHINE_PROGRAM_NAMES) walk(join(pkg, "src", "cli", `${program}.ts`));
    expect(seen.size).toBeGreaterThan(MACHINE_PROGRAM_NAMES.length);
    expect([...outside]).toEqual([]);
  });
});

describe("userData", () => {
  const text = userData();
  const document = JSON.parse(text.slice(text.indexOf("\n") + 1)) as {
    packages: string[];
    write_files: { path: string; permissions: string; content: string }[];
    runcmd: string[][];
  };

  it("is a cloud-init file that starts the guest agent", () => {
    expect(text.startsWith("#cloud-config\n")).toBe(true);
    expect(document.packages).toEqual(["qemu-guest-agent"]);
    expect(document.runcmd).toEqual([["systemctl", "start", "qemu-guest-agent"]]);
  });

  it("has each file of the guest, byte for byte, and no other file", () => {
    expect(document.write_files).toEqual(GUEST_FILES.map((entry) => ({ path: `${GUEST_STAGING}/${entry.name}`, permissions: entry.mode, content: entry.content })));
  });
});

describe("installSteps", () => {
  const steps = installSteps();
  const argvOf = (step: GuestStep): Argv | undefined => (step.kind === "hash" ? undefined : step.argv);

  it("starts no shell, and has a name for each step", () => {
    expect(new Set(steps.map((step) => step.name)).size).toBe(steps.length);
    for (const step of steps) {
      const argv = argvOf(step);
      if (argv !== undefined) expect(["sh", "bash", "dash"], step.name).not.toContain(argv[0]);
    }
  });

  it("compares the hash of each download after the download and before its extract", () => {
    for (const download of [TEMPLATE_DOWNLOADS.runner, TEMPLATE_DOWNLOADS.package]) {
      const get = steps.findIndex((step) => step.kind === "run" && step.argv[0] === "curl" && step.argv.includes(download.url));
      const hash = steps.findIndex((step) => step.kind === "hash" && step.download === download);
      const file = steps[hash]?.kind === "hash" ? (steps[hash] as { file: string }).file : "";
      const extract = steps.findIndex((step) => step.kind === "run" && step.argv[0] === "tar" && step.argv.includes(file));
      expect(get, download.url).toBeGreaterThanOrEqual(0);
      expect(hash).toBeGreaterThan(get);
      expect(extract).toBeGreaterThan(hash);
    }
  });

  // The install of systemd-resolved changes /etc/resolv.conf. A later download can fail, thus the resolver comes after
  // each step that uses the network.
  it("asks DHCP with the MAC address as the client id, so that a clone with an old MAC address gets the old lease", () => {
    const network = GUEST_FILES.find((file) => file.name === "10-runner.network");
    expect(network?.content.split("\n")).toEqual(expect.arrayContaining(["DHCP=yes", "[DHCPv4]", "ClientIdentifier=mac"]));
    expect(network!.content.indexOf("[DHCPv4]")).toBeGreaterThan(network!.content.indexOf("[Network]"));
  });

  it("installs the DNS resolver after each step that uses the network", () => {
    const resolver = steps.findIndex((step) => step.kind === "run" && step.argv.includes("systemd-resolved") && step.argv.includes("install"));
    const network = steps.flatMap((step, index) => (step.kind === "run" && (step.argv[0] === "curl" || step.argv.includes("apt-get")) && index !== resolver && !step.argv.includes("clean") ? [index] : []));
    expect(resolver).toBeGreaterThan(Math.max(...network));
    expect(steps.some((step) => step.kind === "run" && GUEST_PACKAGES.every((name) => step.argv.includes(name)))).toBe(true);
  });

  // The browser tests of a job written for the runner images of GitHub ask Playwright for the channel chrome, at
  // /opt/google/chrome/chrome. The template has the Chromium of Debian, and a link at that path after its install.
  it("installs a browser, and links it at the path of the channel chrome after the install", () => {
    expect(GUEST_PACKAGES).toContain("chromium");
    const install = steps.findIndex((step) => step.kind === "run" && step.argv.includes("install") && step.argv.includes("chromium"));
    const folder = steps.findIndex((step) => step.kind === "run" && step.argv[0] === "mkdir" && step.argv.at(-1) === "/opt/google/chrome");
    const link = steps.findIndex((step) => step.kind === "run" && step.argv[0] === "ln" && step.argv.at(-2) === GUEST_BROWSER && step.argv.at(-1) === CHROME_CHANNEL_PATH);
    expect(install).toBeGreaterThanOrEqual(0);
    expect(folder).toBeGreaterThan(install);
    expect(link).toBeGreaterThan(folder);
    expect(CHROME_CHANNEL_PATH).toBe("/opt/google/chrome/chrome");
    const check = SMOKE_CHECKS.find((entry) => entry.argv.includes(CHROME_CHANNEL_PATH));
    expect(check?.argv.slice(0, 4)).toEqual(["runuser", "-u", MACHINE_LAYOUT.user, "--"]);
    expect(check?.expect).toBe("zero");
  });

  // A job on a clone has no sudo, and the template has no package lists. Thus `playwright install-deps` finds a
  // missing package only by name, and it cannot install the package. Each package of the browser tests is in the template.
  it("installs the display and the fonts of the browser tests with the browser", () => {
    expect(BROWSER_TEST_PACKAGES).toEqual(expect.arrayContaining(["xvfb", "fonts-noto-color-emoji", "fonts-freefont-ttf"]));
    const install = steps.find((step) => step.kind === "run" && step.argv.includes("install") && step.argv.includes("chromium"));
    expect(install?.kind === "run" ? BROWSER_TEST_PACKAGES.filter((name) => !install.argv.includes(name)) : ["no install step"]).toEqual([]);
    expect(new Set(GUEST_PACKAGES).size).toBe(GUEST_PACKAGES.length);
  });

  it("installs each file of the guest to its target, before the enable of the units", () => {
    const enable = steps.findIndex((step) => step.kind === "run" && step.argv[0] === "systemctl" && step.argv[1] === "enable");
    for (const entry of GUEST_FILES) {
      const at = steps.findIndex((step) => step.kind === "run" && step.argv[0] === "install" && step.argv.at(-1) === entry.target);
      expect(at, entry.name).toBeGreaterThanOrEqual(0);
      expect(at, entry.name).toBeLessThan(enable);
      expect(argvOf(steps[at] as GuestStep)).toEqual(["install", "-D", "-m", entry.mode, `${GUEST_STAGING}/${entry.name}`, entry.target]);
    }
  });

  it("ends with no machine id, no ssh and no cloud-init in a clone", () => {
    const words = steps.map((step) => (argvOf(step) ?? []).join(" "));
    expect(words).toContain("truncate -s 0 /etc/machine-id");
    expect(words).toContain("systemctl mask ssh.service ssh.socket");
    expect(words).toContain("touch /etc/cloud/cloud-init.disabled");
    expect(words.indexOf("truncate -s 0 /etc/machine-id")).toBeGreaterThan(words.findIndex((word) => word.startsWith("systemctl enable")));
  });
});

describe("TEMPLATE_DOWNLOADS", () => {
  it("has a fixed version and hash for each download", () => {
    const { image, runner } = TEMPLATE_DOWNLOADS;
    const pack = TEMPLATE_DOWNLOADS.package;
    expect(image.digest).toMatch(/^[0-9a-f]{128}$/);
    expect(runner.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(pack.digest).toMatch(/^[0-9a-f]{128}$/);
    expect(runner.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pack.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(runner.url).toContain(`/v${runner.version}/actions-runner-linux-x64-${runner.version}.tar.gz`);
    expect(pack.url).toBe(`https://registry.npmjs.org/@mark1russell7/runner-dispatch/-/runner-dispatch-${pack.version}.tgz`);
    for (const download of [image, runner, pack]) expect(download.url.startsWith("https://"), download.url).toBe(true);
  });
});

describe("templateOptionProblems", () => {
  it("accepts the defaults", () => {
    expect(templateOptionProblems(TEMPLATE_DEFAULTS)).toEqual([]);
  });

  it("refuses each name with a character outside letters, digits and . _ -", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 20 }).filter((text) => /[^A-Za-z0-9._-]/.test(text)), (name) => {
        for (const field of ["name", "storage", "snippets", "bridge"] as const) {
          expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, [field]: name }), field).toHaveLength(1);
        }
      }),
      { numRuns: 300, seed: 20261212 },
    );
  });

  it("refuses a VMID, a size or a folder out of range", () => {
    expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, vmid: 99 })).toHaveLength(1);
    expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, vmid: Number.NaN })).toHaveLength(1);
    expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, diskGb: 4 })).toHaveLength(1);
    expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, work: "relative/folder" })).toHaveLength(1);
    expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, work: "/var/../etc" })).toHaveLength(1);
    expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, work: "/var/a b" })).toHaveLength(1);
  });
});

describe("guestCommand", () => {
  const host = (result: CommandResult): TemplateHost => ({ run: async () => result, now: () => 0, wait: async () => undefined, log: () => undefined });

  it("gives the result of the command in the guest", async () => {
    await expect(guestCommand(host(exited({ code: 3, stdout: "out", stderr: "err" })), 101, ["true"], 10)).resolves.toEqual({ code: 3, stdout: "out", stderr: "err" });
  });

  it("reads the JSON also when qm gives the exit code of the guest", async () => {
    const reply = exited({ code: 4, stdout: "", stderr: "" });
    await expect(guestCommand(host({ ...reply, code: 4 }), 101, ["false"], 10)).resolves.toMatchObject({ code: 4 });
  });

  it("fails when the command does not end in the time", async () => {
    await expect(guestCommand(host(ok('{"pid":42}')), 101, ["sleep", "99"], 5)).rejects.toThrow("did not end in 5 seconds");
  });

  it("fails when the guest agent gives no JSON", async () => {
    await expect(guestCommand(host(fail(255, "QEMU guest agent is not running")), 101, ["true"], 5)).rejects.toThrow("guest agent is not running");
  });
});

describe("waitForAgent", () => {
  it("waits until the agent answers, and stops at the limit", async () => {
    const node = fakeNode({ agentAfter: 3 });
    node.vms.set(200, { template: false, running: true, pings: 0 });
    await expect(waitForAgent(node.host, 200, 60, 5)).resolves.toBe(true);
    expect(node.clock).toBe(15_000);
    const never = fakeNode({ agentAfter: 1_000_000 });
    never.vms.set(200, { template: false, running: true, pings: 0 });
    await expect(waitForAgent(never.host, 200, 60, 5)).resolves.toBe(false);
    expect(never.clock).toBe(60_000);
  });
});

describe("buildTemplate", () => {
  it("builds the template, and the next build changes nothing", async () => {
    const node = fakeNode();
    await expect(buildTemplate(node.host)).resolves.toEqual({ status: "built", vmid: 9000, runnerVersion: TEMPLATE_DOWNLOADS.runner.version });
    expect(node.vms.get(9000)).toMatchObject({ template: true, running: false });
    expect(node.content.get("local")).toBe("iso,vztmpl,backup,snippets");
    expect(qmVerbs(node)).toEqual(["status", "create", "set", "disk", "set", "start", "shutdown", "set", "template"]);
    // The cloud-init file is on the node during the build, and it goes at the end.
    const write = node.calls.find((call) => call.argv[0] === "dd");
    expect(write).toEqual({ argv: ["dd", "of=/var/lib/vz/snippets/runner-dispatch-build-9000.yaml", "status=none"], input: userData() });
    expect(node.files.has("/var/lib/vz/snippets/runner-dispatch-build-9000.yaml")).toBe(false);
    // Each install step went through the guest agent, in its order. The user did not exist, thus useradd ran.
    const expected = installSteps().flatMap((step): Argv[] =>
      step.kind === "hash" ? [[`${step.download.algorithm}sum`, step.file]] : step.kind === "run" && step.unless !== undefined ? [step.unless, step.argv] : [step.argv],
    );
    expect(node.guestCalls.map((call) => call.argv)).toEqual(expected);
    expect(node.calls.filter((call) => call.argv[0] === "curl")).toHaveLength(1);

    const calls = node.calls.length;
    await expect(buildTemplate(node.host)).resolves.toEqual({ status: "exists", vmid: 9000 });
    expect(node.calls.slice(calls).map((call) => call.argv.slice(0, 2).join(" "))).toEqual(["qm status", "qm config"]);
  });

  it("uses the image on the node when its hash is right, and keeps the content types of the storage", async () => {
    const node = fakeNode({ content: "iso,snippets" });
    const image = `${TEMPLATE_DEFAULTS.work}/${TEMPLATE_DOWNLOADS.image.url.split("/").pop() ?? ""}`;
    node.files.set(image, TEMPLATE_DOWNLOADS.image.digest);
    await buildTemplate(node.host);
    expect(node.calls.filter((call) => call.argv[0] === "curl")).toEqual([]);
    expect(node.calls.filter((call) => call.argv[0] === "pvesm" && call.argv[1] === "set")).toEqual([]);
    expect(node.calls.find((call) => call.argv.includes("--scsi0"))?.argv.at(-1)).toBe(`local-lvm:0,import-from=${image},discard=on,iothread=1`);
  });

  it("stops before a VM when the image has a wrong hash", async () => {
    const node = fakeNode({ imageDigest: "0".repeat(128) });
    await expect(buildTemplate(node.host)).rejects.toThrow("The image has a wrong SHA512.");
    expect(node.vms.size).toBe(0);
  });

  it("refuses a VM with the id that is not a template", async () => {
    const node = fakeNode();
    node.vms.set(9000, { template: false, running: false, pings: 0 });
    await expect(buildTemplate(node.host)).rejects.toThrow("is not a template");
    expect(qmVerbs(node)).toEqual(["status", "config"]);
  });

  it("refuses settings that are not valid, before a command", async () => {
    const node = fakeNode();
    await expect(buildTemplate(node.host, { options: { ...TEMPLATE_DEFAULTS, bridge: "vmbr0;reboot" } })).rejects.toThrow(RangeError);
    expect(node.calls).toEqual([]);
  });

  it("names the step that fails, and keeps the VM for a read", async () => {
    const node = fakeNode({ guest: (argv) => (argv.includes("build-essential") ? fail(100, "E: Unable to locate package") : goodGuest(argv)) });
    await expect(buildTemplate(node.host)).rejects.toThrow(/the packages of the runner program and of the usual jobs" failed: the code is 100: E: Unable to locate package\. The VM 9000 stays/);
    expect(node.vms.get(9000)).toMatchObject({ template: false, running: true });
  });

  it("fails on a download with a wrong hash in the guest, before its extract", async () => {
    const node = fakeNode({ guest: (argv) => (argv[0] === "sha256sum" ? ok(`${"f".repeat(64)}  /tmp/runner.tar.gz\n`) : goodGuest(argv)) });
    await expect(buildTemplate(node.host)).rejects.toThrow('The step "the hash of the runner program" failed: the file has a wrong SHA256');
    expect(node.guestCalls.some((call) => call.argv[0] === "tar")).toBe(false);
  });

  it("fails when the runner program gives a different version", async () => {
    const node = fakeNode({ guest: (argv) => (argv[0] === "runuser" ? ok("2.300.0\n") : goodGuest(argv)) });
    await expect(buildTemplate(node.host)).rejects.toThrow(`the version is "2.300.0", not ${TEMPLATE_DOWNLOADS.runner.version}`);
  });

  it("fails when the guest agent does not start", async () => {
    const node = fakeNode({ agentAfter: 1_000_000 });
    await expect(buildTemplate(node.host)).rejects.toThrow("did not start in 900 seconds");
    expect(node.guestCalls).toEqual([]);
  });
});

describe("a template with caches", () => {
  const caches: TemplateCaches = { lockfiles: ["https://raw.example.com/octo/app/main/pnpm-lock.yaml"], browsers: ["chromium"], images: ["postgres:18", "redis:8"], npmProxy: "http://10.0.0.2:4873" };
  const guest = (down: () => boolean = () => false): Guest => (argv) => {
    if (argv[0] === "sha512sum" && argv[1] === "/tmp/pnpm.tgz") return ok(`${PNPM_DOWNLOAD.digest}  /tmp/pnpm.tgz\n`);
    if (argv[0] === "stat" && argv[2] === "%U:%G") return ok(`${MACHINE_LAYOUT.user}:${MACHINE_LAYOUT.user}\n`);
    if (argv.includes("find") && argv[0] === "runuser") return ok("/var/cache/x/cli.js\n");
    if (argv[0] === "docker" && argv.at(-1) === "redis:8" && down()) return fail(1, "toomanyrequests");
    return goodGuest(argv);
  };

  it("fills the caches after the runner program and before the DNS resolver, and removes the user of the caches", async () => {
    const node = fakeNode({ guest: guest() });
    const result = await buildTemplate(node.host, { caches });
    expect(result).toMatchObject({ status: "built", runnerVersion: TEMPLATE_DOWNLOADS.runner.version });
    expect(result.caches?.map((cache) => [cache.kind, cache.filled])).toEqual([["packages", true], ["browsers", true], ["image", true], ["image", true]]);
    const words = node.guestCalls.map((call) => call.argv.join(" "));
    const at = (part: string): number => words.findIndex((word) => word.includes(part));
    const order = [at("Runner.Listener"), at("useradd --system"), at(" fetch "), at("docker pull"), at("pkill "), at("userdel "), at("systemd-resolved")];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(-1);
    // Each step of the build without caches is there, in its order.
    const plain = fakeNode();
    await buildTemplate(plain.host);
    const rest = words.filter((word) => plain.guestCalls.some((call) => call.argv.join(" ") === word));
    expect(rest).toEqual(plain.guestCalls.map((call) => call.argv.join(" ")));
    for (const step of cacheEndSteps(caches)) if (step.kind === "run") expect(words).toContain(step.argv.join(" "));
    // The cloud-init file has the files of the caches.
    expect(node.calls.find((call) => call.argv[0] === "dd")?.input).toBe(userData([...GUEST_FILES, ...cacheFiles(caches, dirname(MACHINE_LAYOUT.runner))]));
  });

  it("makes the new template the current one when one image does not come, and tells that image", async () => {
    const node = fakeNode({ guest: guest(() => true) });
    const report = await refreshTemplate(node.host, { slots: [9000, 9001], caches });
    expect(report).toMatchObject({ status: "rebuilt", current: 9000 });
    expect(report.caches?.filter((cache) => !cache.filled)).toMatchObject([{ kind: "image", name: "redis:8", problem: expect.stringContaining("toomanyrequests") as string }]);
    const names = report.checks?.results.map((check) => check.name) ?? [];
    expect(names).toContain("the image postgres:18 is there");
    expect(names).not.toContain("the image redis:8 is there");
  });

  it("keeps the current template when a clone does not reach the npm registry of the local network", async () => {
    const node = fakeNode({ guest: (argv) => (argv.at(-1) === "http://10.0.0.2:4873/-/ping" ? fail(7, "refused") : guest()(argv)) });
    await expect(refreshTemplate(node.host, { slots: [9000, 9001], caches })).resolves.toMatchObject({ status: "refused", current: null, checks: { pass: false } });
  });

  it("refuses caches that are not valid, before a command", async () => {
    const node = fakeNode();
    const bad = { ...caches, images: ["--privileged"] };
    await expect(buildTemplate(node.host, { caches: bad })).rejects.toThrow(RangeError);
    await expect(refreshTemplate(node.host, { slots: [9000, 9001], caches: bad })).rejects.toThrow(RangeError);
    await expect(smokeTemplate(node.host, { caches: bad })).rejects.toThrow(RangeError);
    expect(node.calls).toEqual([]);
  });
});

describe("runGuestSteps", () => {
  it("skips a step when its check passes, and accepts the codes of a pass", async () => {
    const node = fakeNode({ guest: (argv) => (argv[0] === "id" ? ok("uid=1000") : argv[0] === "cloud-init" ? fail(2, "degraded") : ok()) });
    node.vms.set(300, { template: false, running: true, pings: 0 });
    const steps: GuestStep[] = [
      { kind: "run", name: "wait", argv: ["cloud-init", "status", "--wait"], limit: 10, codes: [0, 2] },
      { kind: "run", name: "user", argv: ["useradd", "runner"], limit: 10, unless: ["id", "runner"] },
    ];
    await expect(runGuestSteps(node.host, 300, steps)).resolves.toBe("");
    expect(node.guestCalls.map((call) => call.argv[0])).toEqual(["cloud-init", "id"]);
    expect(node.lines).toEqual(["step 1 of 2: wait", "step 2 of 2: user"]);
  });
});

describe("refreshTemplate", () => {
  const slots = [9000, 9001] as const;
  const CURRENT = `runner-dispatch;${CURRENT_TEMPLATE_TAG}`;
  const HOUR = 3_600_000;
  const tags = (node: FakeNode): (string | undefined)[] => slots.map((vmid) => node.vms.get(vmid)?.tags);

  it("builds the two templates in turn, and the current one stays until the new one passed its checks", async () => {
    const node = fakeNode();
    await expect(refreshTemplate(node.host, { slots })).resolves.toMatchObject({ status: "rebuilt", current: 9000, hours: null, runnerVersion: TEMPLATE_DOWNLOADS.runner.version, checks: { pass: true } });
    expect(tags(node)).toEqual([CURRENT, undefined]);

    node.clock += (REFRESH_HOURS - 1) * HOUR;
    const calls = node.calls.length;
    await expect(refreshTemplate(node.host, { slots })).resolves.toMatchObject({ status: "fresh", current: 9000 });
    // A fresh template needs three reads, and no change.
    expect(node.calls.slice(calls).map((call) => call.argv.slice(0, 2).join(" "))).toEqual(["qm config", "qm config", "date +%s"]);

    for (const [current, expected] of [[9001, ["runner-dispatch", CURRENT]], [9000, [CURRENT, "runner-dispatch"]]] as const) {
      node.clock += 24 * HOUR;
      await expect(refreshTemplate(node.host, { slots })).resolves.toMatchObject({ status: "rebuilt", current });
      expect(tags(node)).toEqual(expected);
      expect(slots.map((vmid) => node.vms.get(vmid)?.template)).toEqual([true, true]);
    }
    expect([...node.vms.keys()].sort()).toEqual([9000, 9001]);
  });

  it("keeps the current template when the new one does not pass a check, and removes the new one", async () => {
    let good = true;
    const node = fakeNode({ guest: (argv) => (argv[0] === "getent" && !good ? fail(2, "") : goodGuest(argv)) });
    await refreshTemplate(node.host, { slots });
    good = false;
    node.clock += 24 * HOUR;
    await expect(refreshTemplate(node.host, { slots })).resolves.toMatchObject({ status: "refused", current: 9000, checks: { pass: false } });
    expect(tags(node)).toEqual([CURRENT, undefined]);
    expect(node.vms.get(9000)?.template).toBe(true);
  });

  it("keeps the current template when a step of the build fails, and removes the rest of that build the next time", async () => {
    let good = true;
    const node = fakeNode({ guest: (argv) => (argv[0] === "runuser" && !good ? fail(1, "no space") : goodGuest(argv)) });
    await refreshTemplate(node.host, { slots });
    good = false;
    node.clock += 24 * HOUR;
    await expect(refreshTemplate(node.host, { slots })).rejects.toThrow("The VM 9001 stays for a read.");
    expect(tags(node)).toEqual([CURRENT, "runner-dispatch"]);
    good = true;
    await expect(refreshTemplate(node.host, { slots })).resolves.toMatchObject({ status: "rebuilt", current: 9001 });
  });

  it("waits while a clone uses the old template", async () => {
    const node = fakeNode();
    node.vms.set(9000, { template: true, running: false, pings: 0, tags: CURRENT, built: START - 90_000 });
    node.vms.set(9001, { template: true, running: false, pings: 0, tags: "runner-dispatch", built: START - 180_000, linked: true });
    await expect(refreshTemplate(node.host, { slots })).resolves.toEqual({ status: "busy", current: 9000, hours: 25 });
    expect(qmVerbs(node)).toEqual(["config", "config", "destroy"]);
    expect(node.vms.size).toBe(2);
  });

  it("takes the newest template as the current one when none or each of the two has the tag", async () => {
    for (const each of ["runner-dispatch", CURRENT]) {
      const node = fakeNode();
      node.vms.set(9000, { template: true, running: false, pings: 0, tags: each, built: START - 180_000 });
      node.vms.set(9001, { template: true, running: false, pings: 0, tags: each, built: START - 90_000 });
      await expect(refreshTemplate(node.host, { slots })).resolves.toMatchObject({ status: "rebuilt", current: 9000 });
      expect(tags(node)).toEqual([CURRENT, "runner-dispatch"]);
    }
  });

  it("does not touch a VM that the build did not make, and starts nothing for inputs that are not valid", async () => {
    const node = fakeNode();
    node.vms.set(9001, { template: false, running: true, pings: 0, tags: "database" });
    await expect(refreshTemplate(node.host, { slots })).rejects.toThrow("The VM 9001 does not have the tag runner-dispatch.");
    expect(qmVerbs(node)).toEqual(["config", "config"]);
    const calls = node.calls.length;
    for (const bad of [{ slots: [9000, 9000] }, { slots: [9000, 99] }, { slots, hours: -1 }, { slots, clone: 9001 }] as const) {
      await expect(refreshTemplate(node.host, bad)).rejects.toThrow(RangeError);
    }
    expect(node.calls).toHaveLength(calls);
    const down: TemplateHost = { ...node.host, run: async () => fail(255, "ssh: connect to host pve1 port 22: No route to host") };
    await expect(refreshTemplate(down, { slots })).rejects.toThrow("No route to host");
  });

  it("makes the template in its pool, thus the permissions of the pool come back with it", async () => {
    const node = fakeNode();
    await refreshTemplate(node.host, { slots, options: { ...TEMPLATE_DEFAULTS, pool: "runner-templates" } });
    const create: readonly string[] = node.calls.find((call) => call.argv[1] === "create")?.argv ?? [];
    expect(create.slice(create.indexOf("--pool"))).toEqual(["--pool", "runner-templates"]);
    expect(templateOptionProblems({ ...TEMPLATE_DEFAULTS, pool: "a pool" })).toHaveLength(1);
  });
});

describe("smokeTemplate", () => {
  const built = async (guest?: Guest): Promise<FakeNode> => {
    const node = fakeNode(guest === undefined ? {} : { guest });
    node.vms.set(9000, { template: true, running: false, pings: 0 });
    return node;
  };

  it("passes each check in a clone, and removes the clone", async () => {
    const node = await built();
    const report = await smokeTemplate(node.host);
    expect(report.results.filter((result) => !result.pass)).toEqual([]);
    expect(report).toMatchObject({ clone: 101, pass: true });
    expect(report.results).toHaveLength(SMOKE_CHECKS.length);
    expect(node.vms.has(101)).toBe(false);
    expect(node.guestCalls.every((call) => call.vmid === 101)).toBe(true);
    expect(node.calls.find((call) => call.argv[1] === "clone")?.argv).toEqual(["qm", "clone", "9000", "101", "--name", "runner-dispatch-smoke"]);
  });

  it("reports each failed check, and removes the clone", async () => {
    const node = await built((argv) => (argv[0] === "getent" ? fail(2, "") : argv.includes("ssh.service") && argv[1] === "is-active" ? ok() : goodGuest(argv)));
    const report = await smokeTemplate(node.host);
    expect(report.pass).toBe(false);
    expect(report.results.filter((result) => !result.pass).map((result) => result.name)).toEqual(["the clone resolves github.com", "ssh does not run"]);
    expect(node.vms.has(101)).toBe(false);
  });

  it("removes the clone when its guest agent does not start", async () => {
    const node = fakeNode({ agentAfter: 1_000_000 });
    node.vms.set(9000, { template: true, running: false, pings: 0 });
    await expect(smokeTemplate(node.host)).rejects.toThrow("The guest agent of the clone 101 did not start in 300 seconds.");
    expect(node.vms.has(101)).toBe(false);
  });

  it("makes the clone with the VMID that it gets, and refuses a VMID that is taken", async () => {
    const node = await built();
    const report = await smokeTemplate(node.host, { clone: 9001 });
    expect(report).toMatchObject({ clone: 9001, pass: true });
    expect(node.calls.find((call) => call.argv[1] === "clone")?.argv).toEqual(["qm", "clone", "9000", "9001", "--name", "runner-dispatch-smoke"]);
    expect(node.vms.has(9001)).toBe(false);
    node.vms.set(9002, { template: false, running: true, pings: 0 });
    await expect(smokeTemplate(node.host, { clone: 9002 })).rejects.toThrow("Proxmox VE gave no free VMID 9002: VM 9002 already exists");
    await expect(smokeTemplate(node.host, { clone: 9000 })).rejects.toThrow(RangeError);
    expect(node.calls.filter((call) => call.argv[1] === "clone")).toHaveLength(1);
    expect(node.vms.get(9002)).toMatchObject({ running: true });
  });

  it("refuses a VMID that is not a template", async () => {
    const node = fakeNode();
    await expect(smokeTemplate(node.host)).rejects.toThrow("The VM 9000 is not a template. Build it first.");
    expect(node.vms.size).toBe(0);
  });
});
