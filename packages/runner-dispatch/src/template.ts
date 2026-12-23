import { MACHINE_LAYOUT } from "./machine.ts";
import { CURRENT_TEMPLATE_TAG, MACHINE_FILES } from "./proxmox.ts";
import { cacheChecks, cacheEndSteps, cacheFiles, cacheProblems, cacheSetupSteps, filledCaches, fillCaches } from "./template-caches.ts";
import type { CacheGuest, CacheResult, TemplateCaches } from "./template-caches.ts";

export { BROWSER_CACHE, cacheProblems, DOCKER_PACKAGES, parseTemplateCaches, PNPM_DOWNLOAD, PNPM_STORE, TEMPLATE_CACHES_FORMAT } from "./template-caches.ts";
export type { CacheBrowser, CacheResult, CachesReading, TemplateCaches } from "./template-caches.ts";

/**
 * The template of the one-job machines on Proxmox VE. This module has the downloads, the files of the guest, the
 * cloud-init file, the install steps and the checks of a clone as data. It also has the build and the check of a clone
 * as functions on a port.
 *
 * - The port starts the commands of Proxmox VE on a node (`qm`, `pvesm`, `pvesh`) with their arguments.
 * - Each command in the guest goes through the guest agent (`qm guest exec`), also with its arguments. No step starts a
 *   shell, and this module compares the hash of each download.
 * - The port on Node.js is in `cli/template-host.ts`, because the library has no type of a platform.
 */

/** This type is a command with its arguments. The first item is the program. */
export type Argv = readonly [string, ...string[]];

/** This record is the result of one command. */
export interface CommandResult {
  /** This field is the exit code. A command that does not start gives 127. */
  readonly code: number;
  /** This field is the standard output, as text. */
  readonly stdout: string;
  /** This field is the error output, as text. */
  readonly stderr: string;
}

/** This type gives the operations of a node of Proxmox VE that the build uses. The tests give a stand-in. */
export interface TemplateHost {
  /** This function starts a command on the node with its arguments and no shell. The text `input` goes to its standard input. */
  run(argv: Argv, input?: string): Promise<CommandResult>;
  /** This function gives the time, in milliseconds of a clock that does not go back. */
  now(): number;
  /** This function gives a promise that ends after the time in milliseconds. */
  wait(milliseconds: number): Promise<void>;
  /** This function writes a line of progress for the operator. */
  log(line: string): void;
}

/** This record has the settings of a build on a node. */
export interface TemplateOptions {
  /** This field is the id of the template. */
  readonly vmid: number;
  /** This field is the name of the template. */
  readonly name: string;
  /** This field is the storage of the disk and of the cloud-init drive. */
  readonly storage: string;
  /** This field is the storage of the cloud-init file. It gets the content type `snippets` when it does not have it. */
  readonly snippets: string;
  /** This field is the network bridge of the template. */
  readonly bridge: string;
  /** This field is the size of the disk, in GB. */
  readonly diskGb: number;
  /** This field is the folder of the downloads on the node. */
  readonly work: string;
  /**
   * This optional field is the pool of the template. Proxmox VE deletes the permissions of a VM together with the VM.
   * Thus a template that `refreshTemplate` builds again gets its permissions from its pool. It is not the pool of the machines.
   */
  readonly pool?: string;
}

/** This constant has the default settings of a build. */
export const TEMPLATE_DEFAULTS: TemplateOptions = Object.freeze({
  vmid: 9000,
  name: "runner-dispatch-template",
  storage: "local-lvm",
  snippets: "local",
  bridge: "vmbr0",
  diskGb: 32,
  work: "/var/lib/runner-dispatch-image",
});

/** This type is the hash function of a download. */
export type HashAlgorithm = "sha256" | "sha512";

/** This record is one download with its hash. */
export interface Download {
  /** This field is the URL. */
  readonly url: string;
  /** This field is the hash function. */
  readonly algorithm: HashAlgorithm;
  /** This field is the hash, in lowercase hexadecimal. */
  readonly digest: string;
}

/** This record is a download of a program with its version. */
export interface VersionedDownload extends Download {
  /** This field is the version of the program. */
  readonly version: string;
}

/** This record has the three downloads of a build. */
export interface TemplateDownloads {
  /** This field is the cloud image of Debian. */
  readonly image: Download;
  /** This field is the runner program of GitHub Actions. */
  readonly runner: VersionedDownload;
  /** This field is this package on npm, with the programs of a machine. */
  readonly package: VersionedDownload;
}

const RUNNER_VERSION = "2.338.2";
const PACKAGE_VERSION = "0.1.6";

/**
 * This constant has the downloads of a build. Each has a fixed version and hash. A new runner program must pass the
 * probes of the check on the machine first (R2 in `docs/ROADMAP.md`).
 */
export const TEMPLATE_DOWNLOADS: TemplateDownloads = Object.freeze({
  image: Object.freeze({
    url: "https://cloud.debian.org/images/cloud/trixie/20261209-2687/debian-13-genericcloud-amd64-20261209-2687.qcow2",
    algorithm: "sha512",
    digest:
      "5edd7292735159fc16780bd3a4316e35a3efd1cfd0bf4f8696ebb59142c764d793a4b274bbae704c7cf63b8de8dc8bff03ac8ec2c4f6e1d5e7bd0d13607afb9b",
  }),
  runner: Object.freeze({
    version: RUNNER_VERSION,
    url: `https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz`,
    algorithm: "sha256",
    digest: "baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40",
  }),
  package: Object.freeze({
    version: PACKAGE_VERSION,
    url: `https://registry.npmjs.org/@mark1russell7/runner-dispatch/-/runner-dispatch-${PACKAGE_VERSION}.tgz`,
    algorithm: "sha512",
    digest:
      "6596b19ff013b47c71c87117695c8aa24bfd8ebd6c0e8e5150e02bdc7e435fb98335e1a27ce19d8f469be3ae6e7b697e0bb4ac4ef8df247eb4a1ff4a3f092355",
  }),
});

/** This record has the limits of time of a build, in seconds. */
export interface TemplateLimits {
  /** This field is the longest wait for the guest agent of the build machine. */
  readonly agent: number;
  /** This field is the longest wait for the guest agent of a clone. */
  readonly cloneAgent: number;
  /** This field is the time between two pings of the guest agent. */
  readonly ping: number;
  /** This field is the longest time of one check in a clone. */
  readonly check: number;
  /** This field is the longest time of the shutdown of the build machine. */
  readonly shutdown: number;
}

/** This constant has the default limits of time of a build. */
export const TEMPLATE_LIMITS: TemplateLimits = Object.freeze({ agent: 900, cloneAgent: 300, ping: 5, check: 60, shutdown: 180 });

/** This function gives the folder of a path. */
function folderOf(path: string): string {
  const end = path.lastIndexOf("/");
  return end <= 0 ? "/" : path.slice(0, end);
}

/** This function gives the last part of a path or a URL. */
function lastPart(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** This constant is the folder of the runner program on a machine. */
export const RUNNER_FOLDER: string = folderOf(MACHINE_LAYOUT.runner);
/** This constant is the Node.js of the runner program. The units and the job-started script start the programs with it. */
export const MACHINE_NODE: string = `${RUNNER_FOLDER}/externals/node24/bin/node`;
/** This constant is the folder of the package on a machine. */
export const PACKAGE_FOLDER: string = folderOf(MACHINE_LAYOUT.hook);
/** This constant is the folder of the programs of the package on a machine. */
export const MACHINE_PROGRAMS: string = `${PACKAGE_FOLDER}/package/build/cli`;
/** This constant has the names of the programs of a machine. Each is a file of `src/cli` and an entry of the build. */
export const MACHINE_PROGRAM_NAMES: readonly ["job-started", "start-runner", "idle-stop"] = Object.freeze(["job-started", "start-runner", "idle-stop"] as const);
/** This constant is the folder of the files of the guest at the build boot. cloud-init writes them there. */
export const GUEST_STAGING = "/var/lib/runner-dispatch-image";
/** This constant is the unit that starts the one job when the configuration comes. */
export const PATH_UNIT = "runner-dispatch.path";
/** This constant is the timer that stops a machine that gets no configuration. */
export const IDLE_TIMER = "runner-dispatch-idle.timer";

/** This record is one file of the guest. */
export interface GuestFile {
  /** This field is the name of the file in the folder `GUEST_STAGING`. */
  readonly name: string;
  /** This field is the path of the file in the template. */
  readonly target: string;
  /** This field is the mode of the file in the template. */
  readonly mode: "0644" | "0755";
  /** This field is the text of the file. */
  readonly content: string;
}

const CONFIGURATION_FOLDER = folderOf(MACHINE_FILES.configuration);

/** This constant has the files of the guest: the job-started script, the units of systemd, the folder in memory and the network. */
export const GUEST_FILES: readonly GuestFile[] = Object.freeze(([
  {
    name: "job-started.sh",
    target: MACHINE_LAYOUT.hook,
    mode: "0755",
    content: [
      "#!/bin/sh",
      "# The job-started script of the runner program (ACTIONS_RUNNER_HOOK_JOB_STARTED). It starts the check on the machine",
      "# with the Node.js of the runner program. Each path is absolute. When a file is missing, the script fails, and the",
      "# runner program fails the job before its first step.",
      `exec ${MACHINE_NODE} ${MACHINE_PROGRAMS}/job-started.js ${MACHINE_FILES.check}`,
      "",
    ].join("\n"),
  },
  {
    name: PATH_UNIT,
    target: `/etc/systemd/system/${PATH_UNIT}`,
    mode: "0644",
    content: [
      "[Unit]",
      "Description=The configuration of the one job of this machine",
      "",
      "[Path]",
      `PathExists=${MACHINE_FILES.configuration}`,
      "Unit=runner-dispatch.service",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n"),
  },
  {
    name: "runner-dispatch.service",
    target: "/etc/systemd/system/runner-dispatch.service",
    mode: "0644",
    content: [
      "[Unit]",
      "Description=The one job of this machine, then a stop of the machine",
      "Wants=network-online.target",
      "After=network-online.target",
      "",
      "[Service]",
      "Type=exec",
      `ExecStart=${MACHINE_NODE} ${MACHINE_PROGRAMS}/start-runner.js`,
      "# The machine stops after its job, also when the program fails. A job that runs past the limit stops the machine.",
      "ExecStopPost=/usr/bin/systemctl poweroff --no-block",
      "RuntimeMaxSec=8h",
      "KillMode=mixed",
      "",
    ].join("\n"),
  },
  {
    name: "runner-dispatch-idle.service",
    target: "/etc/systemd/system/runner-dispatch-idle.service",
    mode: "0644",
    content: [
      "[Unit]",
      "Description=Stop the machine when no configuration came",
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${MACHINE_NODE} ${MACHINE_PROGRAMS}/idle-stop.js`,
      "",
    ].join("\n"),
  },
  {
    name: IDLE_TIMER,
    target: `/etc/systemd/system/${IDLE_TIMER}`,
    mode: "0644",
    content: [
      "[Unit]",
      "Description=The time limit of a machine that gets no configuration",
      "",
      "[Timer]",
      "OnBootSec=30min",
      "Unit=runner-dispatch-idle.service",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n"),
  },
  {
    name: "runner-dispatch.tmpfiles",
    target: "/etc/tmpfiles.d/runner-dispatch.conf",
    mode: "0644",
    content: `d ${CONFIGURATION_FOLDER} 0750 root ${MACHINE_LAYOUT.user} -\n`,
  },
  {
    // Each clone gets its address from DHCP. The client id is the MAC address, not a DUID from the machine id.
    // A clone with the MAC address of an old clone thus gets the lease of the old clone, and the pool of the DHCP server stays free.
    name: "10-runner.network",
    target: "/etc/systemd/network/10-runner.network",
    mode: "0644",
    content: ["[Match]", "Name=en* eth*", "", "[Network]", "DHCP=yes", "", "[DHCPv4]", "ClientIdentifier=mac", ""].join("\n"),
  },
] satisfies GuestFile[]).map((file) => Object.freeze(file)));

/**
 * This function gives the cloud-init file of the build boot. It installs and starts the guest agent, and it writes each
 * file of the guest into the folder `GUEST_STAGING`. The install steps then go through the guest agent.
 * The body is JSON, because each JSON document is also a YAML document.
 *
 * @param files - The files of the guest
 * @returns The text of the cloud-init file
 */
export function userData(files: readonly GuestFile[] = GUEST_FILES): string {
  const document = {
    package_update: true,
    packages: ["qemu-guest-agent"],
    write_files: files.map((file) => ({ path: `${GUEST_STAGING}/${file.name}`, permissions: file.mode, content: file.content })),
    runcmd: [["systemctl", "start", "qemu-guest-agent"]],
  };
  return `#cloud-config\n${JSON.stringify(document, null, 2)}\n`;
}

/** This record is one install step in the guest. */
export type GuestStep =
  | {
      /** This step starts a command. */
      readonly kind: "run";
      /** This field is the name of the step in the log and in an error. */
      readonly name: string;
      /** This field is the command. */
      readonly argv: Argv;
      /** This field is the longest time of the command, in seconds. */
      readonly limit: number;
      /** This field has the exit codes of a pass. The default is `[0]`. */
      readonly codes?: readonly number[];
      /** This field is a command. When it gives the code 0, the step does not start its command. */
      readonly unless?: Argv;
    }
  | {
      /** This step compares the hash of a file with the hash of its download. */
      readonly kind: "hash";
      /** This field is the name of the step. */
      readonly name: string;
      /** This field is the path of the file in the guest. */
      readonly file: string;
      /** This field is the download of the file. */
      readonly download: Download;
    }
  | {
      /** This step starts a command, and compares its output with a version. */
      readonly kind: "version";
      /** This field is the name of the step. */
      readonly name: string;
      /** This field is the command. */
      readonly argv: Argv;
      /** This field is the longest time of the command, in seconds. */
      readonly limit: number;
      /** This field is the version that the output must be. */
      readonly version: string;
    };

/** This constant is the browser of the template: the Chromium of Debian. The browser tests of a job start it. */
export const GUEST_BROWSER = "/usr/bin/chromium";

/**
 * This constant is the path of the channel `chrome` of Playwright on Linux. The runner images of GitHub have Google Chrome
 * there. A link at this path gives the browser of the template to a job that asks for that channel.
 */
export const CHROME_CHANNEL_PATH = "/opt/google/chrome/chrome";

/**
 * This constant has the system packages that `playwright install-deps chromium` adds after the libraries of the browser:
 * a virtual display and the fonts of the browser tests. A job on a clone has no sudo, and the template has no package
 * lists. Thus a job cannot install a package, and each package must be in the template.
 */
export const BROWSER_TEST_PACKAGES: readonly string[] = Object.freeze([
  "xvfb",
  "xfonts-scalable",
  "fonts-noto-color-emoji",
  "fonts-unifont",
  "fonts-ipafont-gothic",
  "fonts-wqy-zenhei",
  "fonts-tlwg-loma-otf",
  "fonts-freefont-ttf",
]);

/** This constant has the packages of Debian in the template: the libraries of the runner program (.NET) and the tools of the usual jobs. It also has a browser and the packages of its tests. */
export const GUEST_PACKAGES: readonly string[] = Object.freeze([
  "ca-certificates",
  "curl",
  "git",
  "jq",
  "tar",
  "gzip",
  "unzip",
  "zip",
  "xz-utils",
  "zstd",
  "build-essential",
  "python3",
  "libicu76",
  "libssl3t64",
  "libkrb5-3",
  "libgssapi-krb5-2",
  "zlib1g",
  "chromium",
  "fonts-liberation",
  ...BROWSER_TEST_PACKAGES,
]);

const APT: Argv = ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get"];

/** This function gives a step that starts a command. */
function run(name: string, argv: Argv, limit = 120, more: { readonly codes?: readonly number[]; readonly unless?: Argv } = {}): GuestStep {
  return { kind: "run", name, argv, limit, ...more };
}

/** This function gives the steps of the download of an archive into a folder. */
function archiveSteps(what: string, download: Download, archive: string, folder: string): GuestStep[] {
  return [
    run(`the download of ${what}`, ["curl", "-fsSL", "--retry", "5", "-o", archive, download.url], 900),
    { kind: "hash", name: `the hash of ${what}`, file: archive, download },
    run(`the folder of ${what}`, ["mkdir", "-p", folder]),
    run(`the extract of ${what}`, ["tar", "-xzf", archive, "-C", folder], 300),
    run(`the remove of the archive of ${what}`, ["rm", "-f", archive]),
  ];
}

/**
 * This function gives the install steps of the template, in their order. The guest agent starts each command.
 *
 * 1. The packages of Debian, the user of the runner program, the runner program and this package.
 * 2. The DNS resolver. Its install changes `/etc/resolv.conf`, thus no later step uses the network.
 * 3. The files of the guest, the units of the machine and the network of the clones.
 * 4. No ssh and no cloud-init in a clone, and no machine id: each clone makes its own machine id at its first start.
 *
 * @param downloads - The downloads
 * @param files - The files of the guest
 * @returns The steps
 */
export function installSteps(downloads: TemplateDownloads = TEMPLATE_DOWNLOADS, files: readonly GuestFile[] = GUEST_FILES): GuestStep[] {
  return [...programSteps(downloads), ...sealSteps(files)];
}

/** This function gives the first install steps: the packages of Debian, the user of the runner program, the runner program and this package. */
function programSteps(downloads: TemplateDownloads): GuestStep[] {
  const user = MACHINE_LAYOUT.user;
  return [
    run("the end of cloud-init", ["cloud-init", "status", "--wait"], 1800, { codes: [0, 2] }),
    run("the package lists", [...APT, "update", "-q"], 600),
    run("the packages of the runner program and of the usual jobs", [...APT, "install", "-y", "-q", "--no-install-recommends", ...GUEST_PACKAGES], 1800),
    run("the folder of the channel chrome", ["mkdir", "-p", CHROME_CHANNEL_PATH.slice(0, CHROME_CHANNEL_PATH.lastIndexOf("/"))]),
    run("the browser at the path of the channel chrome", ["ln", "-sfn", GUEST_BROWSER, CHROME_CHANNEL_PATH]),
    run(`the user ${user}`, ["useradd", "--create-home", "--shell", "/bin/bash", user], 60, { unless: ["id", user] }),
    ...archiveSteps("the runner program", downloads.runner, "/tmp/runner.tar.gz", RUNNER_FOLDER),
    run("the Node.js of the runner program", ["test", "-x", MACHINE_NODE]),
    run("the owner of the runner program", ["chown", "-R", `${user}:${user}`, RUNNER_FOLDER], 300),
    {
      kind: "version",
      name: "the start of the runner program",
      argv: ["runuser", "-u", user, "--", `${RUNNER_FOLDER}/bin/Runner.Listener`, "--version"],
      limit: 120,
      version: downloads.runner.version,
    },
    ...archiveSteps("the package", downloads.package, "/tmp/runner-dispatch.tgz", PACKAGE_FOLDER),
    ...MACHINE_PROGRAM_NAMES.map((program) => run(`the program ${program}.js`, ["test", "-f", `${MACHINE_PROGRAMS}/${program}.js`])),
  ];
}

/** This function gives the last install steps. The first of them installs the DNS resolver, thus no later step uses the network. */
function sealSteps(files: readonly GuestFile[]): GuestStep[] {
  return [
    run("the DNS resolver", [...APT, "install", "-y", "-q", "--no-install-recommends", "systemd-resolved"], 900),
    ...files.map((file) => run(`the file ${file.target}`, ["install", "-D", "-m", file.mode, `${GUEST_STAGING}/${file.name}`, file.target])),
    run("the units of systemd", ["systemctl", "daemon-reload"]),
    run("the units of the machine", ["systemctl", "enable", PATH_UNIT, IDLE_TIMER]),
    // The network files of cloud-init name the MAC address of the build machine.
    run("the remove of the network files of cloud-init", [
      "find",
      "/etc",
      "-maxdepth",
      "3",
      "-type",
      "f",
      "(",
      "-path",
      "/etc/netplan/*",
      "-o",
      "-path",
      "/etc/network/interfaces.d/*",
      ")",
      "-name",
      "*cloud-init*",
      "-delete",
    ]),
    run("the network of the clones", ["systemctl", "enable", "systemd-networkd", "systemd-resolved"]),
    run("no remote login", ["systemctl", "mask", "ssh.service", "ssh.socket"]),
    run("no cloud-init in a clone", ["touch", "/etc/cloud/cloud-init.disabled"]),
    run("the cache of the packages", [...APT, "clean"]),
    run("the remove of the package lists", ["find", "/var/lib/apt/lists", "-mindepth", "1", "-delete"]),
    run("the machine id", ["truncate", "-s", "0", "/etc/machine-id"]),
    run("the machine id of D-Bus", ["rm", "-f", "/var/lib/dbus/machine-id"]),
  ];
}

/** This type is the expected result of a check: the exit code 0, another exit code, or an output. */
export type CheckExpect = "zero" | "non-zero" | { readonly stdout: string };

/** This record is one check in a clone of the template. */
export interface SmokeCheck {
  /** This field is the name of the check. */
  readonly name: string;
  /** This field is the command in the clone. */
  readonly argv: Argv;
  /** This field is the result of a pass. */
  readonly expect: CheckExpect;
}

/** This constant has the checks of a clone. */
export const SMOKE_CHECKS: readonly SmokeCheck[] = Object.freeze(([
  { name: "the path unit waits for a configuration", argv: ["systemctl", "is-active", "--quiet", PATH_UNIT], expect: "zero" },
  { name: "the idle timer runs", argv: ["systemctl", "is-active", "--quiet", IDLE_TIMER], expect: "zero" },
  {
    name: `the folder ${CONFIGURATION_FOLDER} is root:${MACHINE_LAYOUT.user} 750`,
    argv: ["stat", "-c", "%U:%G:%a", CONFIGURATION_FOLDER],
    expect: { stdout: `root:${MACHINE_LAYOUT.user}:750` },
  },
  { name: "the Node.js of the runner program is there", argv: ["test", "-x", MACHINE_NODE], expect: "zero" },
  { name: "the job-started script is there", argv: ["test", "-x", MACHINE_LAYOUT.hook], expect: "zero" },
  ...MACHINE_PROGRAM_NAMES.map(
    (program): SmokeCheck => ({ name: `the program ${program}.js is there`, argv: ["test", "-f", `${MACHINE_PROGRAMS}/${program}.js`], expect: "zero" }),
  ),
  {
    name: "the browser of the channel chrome starts",
    argv: ["runuser", "-u", MACHINE_LAYOUT.user, "--", CHROME_CHANNEL_PATH, "--headless", "--version"],
    expect: "zero",
  },
  { name: "the clone has its own machine id", argv: ["test", "-s", "/etc/machine-id"], expect: "zero" },
  { name: "the clone resolves github.com", argv: ["getent", "hosts", "github.com"], expect: "zero" },
  { name: "the clone reaches GitHub", argv: ["curl", "-fsS", "-o", "/dev/null", "--max-time", "20", "https://api.github.com/zen"], expect: "zero" },
  { name: "ssh does not run", argv: ["systemctl", "is-active", "--quiet", "ssh.service"], expect: "non-zero" },
  { name: "ssh is masked", argv: ["systemctl", "is-enabled", "ssh.service"], expect: { stdout: "masked" } },
] satisfies SmokeCheck[]).map((check) => Object.freeze(check)));

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const TEMPLATE_LINE = /^template: 1$/m;
const TAIL = 500;

/**
 * This function gives the problems of the settings of a build.
 *
 * @param options - The settings
 * @returns The problems. The list is empty for valid settings.
 */
export function templateOptionProblems(options: TemplateOptions): string[] {
  const problems: string[] = [];
  if (!Number.isInteger(options.vmid) || options.vmid < 100 || options.vmid > 999_999_999) problems.push(`The VMID ${String(options.vmid)} is not an integer from 100 to 999999999.`);
  for (const field of ["name", "storage", "snippets", "bridge"] as const) {
    if (!NAME.test(options[field])) problems.push(`The ${field} ${JSON.stringify(options[field])} is not a name of letters, digits and . _ -.`);
  }
  if (options.pool !== undefined && !NAME.test(options.pool)) problems.push(`The pool ${JSON.stringify(options.pool)} is not a name of letters, digits and . _ -.`);
  if (!Number.isInteger(options.diskGb) || options.diskGb < 8 || options.diskGb > 4096) problems.push(`The disk size ${String(options.diskGb)} GB is not an integer from 8 to 4096.`);
  if (!/^\/[^\0\s]*$/.test(options.work) || options.work.split("/").includes("..")) problems.push(`The folder ${JSON.stringify(options.work)} is not an absolute path with no space and no "..".`);
  return problems;
}

/** This function throws when the settings or the caches are not valid. */
function checkOptions(options: TemplateOptions, caches?: TemplateCaches): void {
  const problems = [...templateOptionProblems(options), ...(caches === undefined ? [] : cacheProblems(caches))];
  if (problems.length > 0) throw new RangeError(`The settings of the build are not valid. ${problems.join(" ")}`);
}

/** This function gives the end of an output, for an error text. */
function tail(text: string): string {
  const clean = text.trim();
  return clean.length > TAIL ? `...${clean.slice(-TAIL)}` : clean;
}

/** This function starts a command on the node, and throws when its exit code is not 0. */
async function must(host: TemplateHost, argv: Argv, input?: string): Promise<CommandResult> {
  const result = await host.run(argv, input);
  if (result.code !== 0) throw new Error(`The command ${argv.slice(0, 3).join(" ")} failed with the code ${result.code}: ${tail(result.stderr) || "no error output"}`);
  return result;
}

/** This function tells if the hash of a file on the node is the hash of its download. A missing file gives `false`. */
async function hashMatches(host: TemplateHost, file: string, download: Download): Promise<boolean> {
  const result = await host.run([`${download.algorithm}sum`, file]);
  return result.code === 0 && firstWord(result.stdout) === download.digest.toLowerCase();
}

/** This function gives the first word of a text. */
function firstWord(text: string): string {
  return text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

/** This function reads an object of JSON, or gives `null`. */
function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * This function starts a command in a VM through the guest agent, and gives its result.
 *
 * @param host - The node
 * @param vmid - The VM
 * @param argv - The command in the guest
 * @param limit - The longest time of the command, in seconds
 * @returns The result of the command in the guest
 * @throws Error when the guest agent does not start the command, or when the command does not end in the time
 */
export async function guestCommand(host: TemplateHost, vmid: number, argv: Argv, limit: number): Promise<CommandResult> {
  const id = String(vmid);
  const result = await host.run(["qm", "guest", "exec", id, "--timeout", String(limit), "--", ...argv]);
  // Some versions of qm give the exit code of the command in the guest, thus the JSON tells the result first.
  const reply = jsonObject(result.stdout);
  if (reply === null) {
    throw new Error(`The guest agent of the VM ${id} did not start ${argv[0]} (code ${result.code}): ${tail(result.stderr) || "no error output"}`);
  }
  // With no end in the time, the answer has only the process id, and the command goes on in the guest.
  if (reply["exited"] !== 1 && reply["exited"] !== true) throw new Error(`The command ${argv[0]} did not end in ${limit} seconds in the VM ${id}.`);
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  return { code: typeof reply["exitcode"] === "number" ? reply["exitcode"] : 1, stdout: text(reply["out-data"]), stderr: text(reply["err-data"]) };
}

/**
 * This function waits for the guest agent of a VM.
 *
 * @param host - The node
 * @param vmid - The VM
 * @param limit - The longest wait, in seconds
 * @param pause - The time between two pings, in seconds
 * @returns `true` when the agent answers in the time
 */
export async function waitForAgent(host: TemplateHost, vmid: number, limit: number, pause: number = TEMPLATE_LIMITS.ping): Promise<boolean> {
  const end = host.now() + limit * 1000;
  for (;;) {
    if ((await host.run(["qm", "guest", "cmd", String(vmid), "ping"])).code === 0) return true;
    if (host.now() >= end) return false;
    await host.wait(pause * 1000);
  }
}

/**
 * This function starts the install steps in a VM, in their order.
 *
 * @param host - The node
 * @param vmid - The VM
 * @param steps - The steps
 * @returns The output of the last version step
 * @throws Error at the first step that fails. The text names the step.
 */
export async function runGuestSteps(host: TemplateHost, vmid: number, steps: readonly GuestStep[]): Promise<string> {
  let version = "";
  for (const [index, step] of steps.entries()) {
    host.log(`step ${index + 1} of ${steps.length}: ${step.name}`);
    const fail = (reason: string): never => {
      throw new Error(`The step "${step.name}" failed: ${reason}.`);
    };
    if (step.kind === "hash") {
      const result = await guestCommand(host, vmid, [`${step.download.algorithm}sum`, step.file], 300);
      if (result.code !== 0) fail(`${step.download.algorithm}sum gave the code ${result.code}: ${tail(result.stderr)}`);
      if (firstWord(result.stdout) !== step.download.digest.toLowerCase()) fail(`the file has a wrong ${step.download.algorithm.toUpperCase()}`);
      continue;
    }
    if (step.kind === "version") {
      const result = await guestCommand(host, vmid, step.argv, step.limit);
      if (result.code !== 0) fail(`the code is ${result.code}: ${tail(result.stderr) || tail(result.stdout)}`);
      version = result.stdout.trim();
      if (version !== step.version) fail(`the version is ${JSON.stringify(version)}, not ${step.version}`);
      continue;
    }
    if (step.unless !== undefined && (await guestCommand(host, vmid, step.unless, step.limit)).code === 0) continue;
    const result = await guestCommand(host, vmid, step.argv, step.limit);
    if (!(step.codes ?? [0]).includes(result.code)) fail(`the code is ${result.code}: ${tail(result.stderr) || tail(result.stdout) || "no output"}`);
  }
  return version;
}

/** This record is the result of a build. */
export interface BuildResult {
  /** This field is `built` for a new template, or `exists` when the template was there. */
  readonly status: "built" | "exists";
  /** This field is the id of the template. */
  readonly vmid: number;
  /** This field is the version of the runner program in a new template. */
  readonly runnerVersion?: string;
  /** This optional field has the result of each cache of a new template. It is there only for a build with caches. */
  readonly caches?: readonly CacheResult[];
}

/** This record has the inputs of a build. Each field has a default. */
export interface BuildInputs {
  /** This field has the settings. */
  readonly options?: TemplateOptions;
  /** This field has the downloads. */
  readonly downloads?: TemplateDownloads;
  /** This field has the files of the guest. */
  readonly files?: readonly GuestFile[];
  /** This field has the caches of the template. The default is no cache. */
  readonly caches?: TemplateCaches;
  /** This field has the limits of time. */
  readonly limits?: TemplateLimits;
}

/** This function gives the storage of the snippets the content type `snippets`, when it does not have it. */
async function snippetsContent(host: TemplateHost, storage: string): Promise<void> {
  const list = await must(host, ["pvesm", "status", "--content", "snippets"]);
  const names = list.stdout.split("\n").slice(1).map((line) => line.trim().split(/\s+/)[0] ?? "");
  if (names.includes(storage)) return;
  const config = jsonObject((await must(host, ["pvesh", "get", `/storage/${storage}`, "--output-format", "json"])).stdout);
  const content = typeof config?.["content"] === "string" ? config["content"] : "";
  host.log(`the storage ${storage} gets the content type snippets (it has: ${content || "none"})`);
  await must(host, ["pvesm", "set", storage, "--content", content === "" ? "snippets" : `${content},snippets`]);
}

/** This function downloads the image to the folder of the node, when the folder does not have it with its hash. */
async function downloadImage(host: TemplateHost, work: string, image: Download): Promise<string> {
  await must(host, ["mkdir", "-p", work]);
  const path = `${work}/${lastPart(image.url)}`;
  if (await hashMatches(host, path, image)) return path;
  host.log(`download of ${lastPart(image.url)}`);
  await must(host, ["curl", "-fL", "--retry", "5", "-o", `${path}.part`, image.url]);
  if (!(await hashMatches(host, `${path}.part`, image))) throw new Error(`The image has a wrong ${image.algorithm.toUpperCase()}.`);
  await must(host, ["mv", `${path}.part`, path]);
  return path;
}

/**
 * This function builds the template on a node of Proxmox VE.
 *
 * 1. It stops when the template is there. A VM with the id that is not a template is an error.
 * 2. It downloads the image to the folder `work` of the node, and compares its hash.
 * 3. It writes the cloud-init file, makes the VM with the guest agent, and starts it.
 * 4. It starts the install steps through the guest agent. At a failure, the VM stays for a read.
 *    With `caches`, it fills them before the last steps. A cache that fails does not stop the build.
 * 5. It stops the VM, removes the cloud-init drive, and makes the template. A clone has no cloud-init drive.
 *
 * @param host - The node
 * @param inputs - The settings, the downloads, the files and the limits
 * @returns The result
 * @throws RangeError for settings that are not valid, and Error at a failure of a step
 */
export async function buildTemplate(host: TemplateHost, inputs: BuildInputs = {}): Promise<BuildResult> {
  const options = inputs.options ?? TEMPLATE_DEFAULTS;
  const downloads = inputs.downloads ?? TEMPLATE_DOWNLOADS;
  const files = inputs.files ?? GUEST_FILES;
  const limits = inputs.limits ?? TEMPLATE_LIMITS;
  checkOptions(options, inputs.caches);
  const ownFiles = inputs.caches === undefined ? [] : cacheFiles(inputs.caches, RUNNER_FOLDER);
  const id = String(options.vmid);
  if ((await host.run(["qm", "status", id])).code === 0) {
    if (TEMPLATE_LINE.test((await must(host, ["qm", "config", id])).stdout)) {
      host.log(`the template ${id} is there. Start the check of a clone to examine it.`);
      return { status: "exists", vmid: options.vmid };
    }
    throw new Error(`The VM ${id} is there, and it is not a template. Give a different VMID.`);
  }
  await snippetsContent(host, options.snippets);
  const image = await downloadImage(host, options.work, downloads.image);
  const volume = `${options.snippets}:snippets/runner-dispatch-build-${id}.yaml`;
  const snippet = (await must(host, ["pvesm", "path", volume])).stdout.trim();
  if (!snippet.startsWith("/")) throw new Error(`Proxmox VE gave no path for ${volume}: ${JSON.stringify(snippet)}`);
  await must(host, ["mkdir", "-p", folderOf(snippet)]);
  await must(host, ["dd", `of=${snippet}`, "status=none"], userData([...files, ...ownFiles]));
  await must(host, [
    "qm",
    "create",
    id,
    "--name",
    options.name,
    "--ostype",
    "l26",
    "--cpu",
    "host",
    "--cores",
    "2",
    "--memory",
    "4096",
    "--net0",
    `virtio,bridge=${options.bridge}`,
    "--scsihw",
    "virtio-scsi-single",
    "--agent",
    "enabled=1",
    "--serial0",
    "socket",
    "--vga",
    "serial0",
    "--tags",
    BUILD_TAG,
    ...(options.pool === undefined ? [] : ["--pool", options.pool]),
  ]);
  await must(host, ["qm", "set", id, "--scsi0", `${options.storage}:0,import-from=${image},discard=on,iothread=1`]);
  await must(host, ["qm", "disk", "resize", id, "scsi0", `${options.diskGb}G`]);
  await must(host, ["qm", "set", id, "--ide2", `${options.storage}:cloudinit`, "--boot", "order=scsi0", "--ipconfig0", "ip=dhcp", "--cicustom", `user=${volume}`]);
  await must(host, ["qm", "start", id]);
  host.log("the build boot runs. It takes some minutes.");
  if (!(await waitForAgent(host, options.vmid, limits.agent, limits.ping))) {
    throw new Error(`The guest agent of the VM ${id} did not start in ${limits.agent} seconds. Read the console: qm terminal ${id}`);
  }
  let runnerVersion: string;
  let caches: readonly CacheResult[] | undefined;
  try {
    if (inputs.caches === undefined) runnerVersion = await runGuestSteps(host, options.vmid, installSteps(downloads, files));
    else {
      runnerVersion = await runGuestSteps(host, options.vmid, [...programSteps(downloads), ...cacheSetupSteps(inputs.caches, ownFiles, GUEST_STAGING)]);
      const guest: CacheGuest = { run: (argv, limit) => guestCommand(host, options.vmid, argv, limit), now: () => host.now(), log: (line) => host.log(line) };
      caches = await fillCaches(guest, inputs.caches, MACHINE_NODE);
      await runGuestSteps(host, options.vmid, [...cacheEndSteps(inputs.caches), ...sealSteps(files)]);
    }
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} The VM ${id} stays for a read.`);
  }
  host.log(`the install passed: the runner program ${runnerVersion}`);
  if ((await host.run(["qm", "shutdown", id, "--timeout", String(limits.shutdown)])).code !== 0) await must(host, ["qm", "stop", id]);
  await must(host, ["qm", "set", id, "--delete", "ide2,cicustom,ipconfig0"]);
  await must(host, ["qm", "template", id]);
  await must(host, ["rm", "-f", snippet]);
  host.log(`the template ${id} is ready. Start the check of a clone to examine it.`);
  return { status: "built", vmid: options.vmid, runnerVersion, ...(caches === undefined ? {} : { caches }) };
}

/** This record is the result of one check in a clone. */
export interface CheckResult {
  /** This field is the name of the check. */
  readonly name: string;
  /** This field is `true` for a pass. */
  readonly pass: boolean;
  /** This field tells the result: the exit code, the output or the error. */
  readonly detail: string;
}

/** This record is the result of the check of a clone. */
export interface SmokeReport {
  /** This field is the id of the clone. The clone is gone at the end. */
  readonly clone: number;
  /** This field has the result of each check, in the order of the checks. */
  readonly results: readonly CheckResult[];
  /** This field is `true` when each check passed. */
  readonly pass: boolean;
}

/** This record has the inputs of the check of a clone. Each field has a default. */
export interface SmokeInputs {
  /** This field has the settings. Only the VMID is used. */
  readonly options?: TemplateOptions;
  /**
   * This field is the VMID of the clone, for example a VMID of the range of a dispatcher. The check refuses a VMID that
   * is not free. The default is the next free VMID of Proxmox VE.
   */
  readonly clone?: number;
  /** This field has the checks. */
  readonly checks?: readonly SmokeCheck[];
  /** This field has the caches that the template must have. Their checks come after the other checks. */
  readonly caches?: TemplateCaches;
  /** This field has the limits of time. */
  readonly limits?: TemplateLimits;
}

/** This function gives the result of one check from the result of its command. */
function judge(check: SmokeCheck, result: CommandResult): CheckResult {
  if (check.expect === "zero") return { name: check.name, pass: result.code === 0, detail: `the code is ${result.code}` };
  if (check.expect === "non-zero") return { name: check.name, pass: result.code !== 0, detail: `the code is ${result.code}` };
  const output = result.stdout.trim();
  return { name: check.name, pass: output === check.expect.stdout, detail: `the output is ${JSON.stringify(output)}` };
}

/**
 * This function checks the template with one linked clone. The clone starts, and each check starts in the clone. The
 * clone goes at the end, also after a failure.
 *
 * @param host - The node
 * @param inputs - The settings, the checks and the limits
 * @returns The result of each check
 * @throws Error when the template is not there, or when the clone does not start
 */
export async function smokeTemplate(host: TemplateHost, inputs: SmokeInputs = {}): Promise<SmokeReport> {
  const options = inputs.options ?? TEMPLATE_DEFAULTS;
  const checks = [...(inputs.checks ?? SMOKE_CHECKS), ...(inputs.caches === undefined ? [] : cacheChecks(inputs.caches))];
  const limits = inputs.limits ?? TEMPLATE_LIMITS;
  checkOptions(options, inputs.caches);
  const id = String(options.vmid);
  if (inputs.clone !== undefined && (!Number.isSafeInteger(inputs.clone) || inputs.clone < 100 || inputs.clone === options.vmid)) {
    throw new RangeError(`The VMID ${String(inputs.clone)} of the clone is not a VMID, or it is the VMID of the template.`);
  }
  const config = await host.run(["qm", "config", id]);
  if (config.code !== 0 || !TEMPLATE_LINE.test(config.stdout)) throw new Error(`The VM ${id} is not a template. Build it first.`);
  // The answer is a JSON string, for example "101". With a VMID, Proxmox VE gives it back only when it is free.
  const asked = inputs.clone === undefined ? [] : ["--vmid", String(inputs.clone)];
  const nextid = await host.run(["pvesh", "get", "/cluster/nextid", ...asked, "--output-format", "json"]);
  if (nextid.code !== 0) {
    throw new Error(`Proxmox VE gave no free VMID${inputs.clone === undefined ? "" : ` ${inputs.clone}`}: ${tail(nextid.stderr) || "no error output"}`);
  }
  const next = nextid.stdout.trim().replace(/^"(.*)"$/, "$1");
  const clone = /^\d+$/.test(next) ? Number(next) : Number.NaN;
  if (!Number.isInteger(clone) || clone < 100 || (inputs.clone !== undefined && clone !== inputs.clone)) {
    throw new Error(`Proxmox VE gave no free VMID: ${JSON.stringify(next)}`);
  }
  const cloneId = String(clone);
  await must(host, ["qm", "clone", id, cloneId, "--name", "runner-dispatch-smoke"]);
  try {
    await must(host, ["qm", "start", cloneId]);
    if (!(await waitForAgent(host, clone, limits.cloneAgent, limits.ping))) throw new Error(`The guest agent of the clone ${cloneId} did not start in ${limits.cloneAgent} seconds.`);
    const results: CheckResult[] = [];
    for (const check of checks) {
      try {
        results.push(judge(check, await guestCommand(host, clone, check.argv, limits.check)));
      } catch (error) {
        results.push({ name: check.name, pass: false, detail: error instanceof Error ? error.message : String(error) });
      }
    }
    return { clone, results, pass: results.every((result) => result.pass) };
  } finally {
    await host.run(["qm", "stop", cloneId]);
    if ((await host.run(["qm", "destroy", cloneId, "--purge"])).code !== 0) host.log(`the clone ${cloneId} stays. Remove it: qm destroy ${cloneId} --purge`);
  }
}

/** This record has the inputs of a refresh. Each field but `slots` has a default. */
export interface RefreshInputs {
  /** This field has the two VMIDs of the templates. The refresh builds them in turn. */
  readonly slots: readonly [number, number];
  /** This field has the settings of the build. The VMID comes from `slots`. */
  readonly options?: TemplateOptions;
  /** This field is the largest age of the current template, in hours. A younger template stays. The default is `REFRESH_HOURS`. */
  readonly hours?: number;
  /** This field is the VMID of the clone of the check. The default is the next free VMID of Proxmox VE. */
  readonly clone?: number;
  /** This field has the downloads. */
  readonly downloads?: TemplateDownloads;
  /** This field has the caches of the template. The default is no cache. */
  readonly caches?: TemplateCaches;
  /** This field has the limits of time. */
  readonly limits?: TemplateLimits;
}

/** This constant is the default of the largest age of a template, in hours. It is less than a day, thus a timer of each night builds one time for each start. */
export const REFRESH_HOURS = 20;

/** This record is the result of a refresh. */
export interface RefreshReport {
  /**
   * This field tells what the refresh did.
   *
   * - `fresh`: the current template is younger than the limit, and nothing changed.
   * - `rebuilt`: the new template passed each check, and it became the current one.
   * - `busy`: Proxmox VE did not delete the old template, for example because a clone uses it. The current template stays.
   * - `refused`: the new template did not pass a check. It is gone, and the current template stays.
   */
  readonly status: "fresh" | "rebuilt" | "busy" | "refused";
  /** This field is the VMID of the current template after the refresh, or `null` when there is none. */
  readonly current: number | null;
  /** This field is the age of the template that was current at the start, in hours, or `null` when there was none. */
  readonly hours: number | null;
  /** This field is the version of the runner program in a new template. */
  readonly runnerVersion?: string;
  /** This field has the checks of a new template. */
  readonly checks?: SmokeReport;
  /** This optional field has the result of each cache of a new template. It is there only for a refresh with caches. */
  readonly caches?: readonly CacheResult[];
}

/** This constant is the tag of each VM that the build makes. */
const BUILD_TAG = "runner-dispatch";

/** This record is one of the two VMs of a refresh. */
interface Slot {
  readonly vmid: number;
  readonly template: boolean;
  readonly current: boolean;
  /** This field is the time of the build, in seconds of the clock of the node, or 0 when Proxmox VE does not tell it. */
  readonly built: number;
}

/** This function reads one VM of a refresh. It gives `null` when there is none. It throws for a VM that the build did not make. */
async function readSlot(host: TemplateHost, vmid: number): Promise<Slot | null> {
  const config = await host.run(["qm", "config", String(vmid)]);
  if (config.code !== 0) {
    if (config.stderr.includes("does not exist")) return null;
    throw new Error(`Proxmox VE did not give the configuration of the VM ${vmid}: ${tail(config.stderr) || "no error output"}`);
  }
  const tags = (/^tags: (.*)$/m.exec(config.stdout)?.[1] ?? "").split(/[;,\s]+/);
  if (!tags.includes(BUILD_TAG)) throw new Error(`The VM ${vmid} does not have the tag ${BUILD_TAG}. The refresh does not touch it. Give a different VMID.`);
  return {
    vmid,
    template: TEMPLATE_LINE.test(config.stdout),
    current: tags.includes(CURRENT_TEMPLATE_TAG),
    built: Number(/^meta: .*\bctime=(\d+)/m.exec(config.stdout)?.[1] ?? 0),
  };
}

/** This function sets the tags of a template: the tag of the build, and the tag of the current template for `current`. */
async function tagTemplate(host: TemplateHost, vmid: number, current: boolean): Promise<void> {
  await must(host, ["qm", "set", String(vmid), "--tags", current ? `${BUILD_TAG};${CURRENT_TEMPLATE_TAG}` : BUILD_TAG]);
}

/**
 * This function builds a new template next to the current one, and makes it the current one when it passes each check.
 * A timer of the node starts it, for example each night. The machines that operate keep their template.
 *
 * 1. It reads the two VMs of `slots`. The current template is the one with the tag `CURRENT_TEMPLATE_TAG`, or else the newest one.
 * 2. It stops when the current template is younger than the limit.
 * 3. It deletes the VM of the other slot. Proxmox VE refuses this while a linked clone uses it.
 * 4. It builds the template there, and checks one clone of it.
 * 5. It gives the new template the tag, and then takes the tag from the old one.
 *
 * Do not start two refreshes at one time. A provider with `secondTemplate` follows the tag at its next list.
 *
 * @param host - The node
 * @param inputs - The two VMIDs, the settings and the limits
 * @returns The result
 * @throws RangeError for inputs that are not valid, and Error at a failure of the build. The current template then stays.
 */
export async function refreshTemplate(host: TemplateHost, inputs: RefreshInputs): Promise<RefreshReport> {
  const hours = inputs.hours ?? REFRESH_HOURS;
  const options = inputs.options ?? TEMPLATE_DEFAULTS;
  for (const vmid of inputs.slots) checkOptions({ ...options, vmid }, inputs.caches);
  if (inputs.slots.length !== 2 || inputs.slots[0] === inputs.slots[1]) throw new RangeError("The two VMIDs of a refresh are not different.");
  if (!Number.isFinite(hours) || hours < 0) throw new RangeError(`The largest age ${String(hours)} is not a count of hours from 0.`);
  if (inputs.clone !== undefined && inputs.slots.includes(inputs.clone)) throw new RangeError(`The VMID ${inputs.clone} of the clone is a VMID of the templates.`);

  const found = [await readSlot(host, inputs.slots[0]), await readSlot(host, inputs.slots[1])];
  const [current] = found.filter((slot) => slot?.template === true).sort((a, b) => Number(b?.current) - Number(a?.current) || (b?.built ?? 0) - (a?.built ?? 0));
  const now = Number((await must(host, ["date", "+%s"])).stdout.trim());
  const age = current == null ? null : Math.max(0, now - current.built) / 3600;
  if (current != null && age !== null && age < hours) {
    host.log(`the template ${current.vmid} is ${age.toFixed(1)} hours old. The limit is ${hours} hours.`);
    return { status: "fresh", current: current.vmid, hours: age };
  }
  const kept = { current: current?.vmid ?? null, hours: age };
  const vmid = current?.vmid === inputs.slots[0] ? inputs.slots[1] : inputs.slots[0];
  const id = String(vmid);
  const old = found.find((slot) => slot?.vmid === vmid);
  if (old != null) {
    // A VM that is not a template stayed after a build that failed. It can run.
    if (!old.template) await host.run(["qm", "stop", id]);
    const gone = await host.run(["qm", "destroy", id, "--purge"]);
    if (gone.code !== 0) {
      host.log(`the old template ${id} stays: ${tail(gone.stderr) || "no error output"}`);
      return { status: "busy", ...kept };
    }
  }
  const own = { ...options, vmid };
  const limits = inputs.limits === undefined ? {} : { limits: inputs.limits };
  const built = await buildTemplate(host, { options: own, ...limits, ...(inputs.downloads === undefined ? {} : { downloads: inputs.downloads }), ...(inputs.caches === undefined ? {} : { caches: inputs.caches }) });
  const caches = built.caches === undefined ? {} : { caches: built.caches };
  const checks = await smokeTemplate(host, {
    options: own,
    ...limits,
    ...(inputs.clone === undefined ? {} : { clone: inputs.clone }),
    ...(inputs.caches === undefined || built.caches === undefined ? {} : { caches: filledCaches(inputs.caches, built.caches) }),
  });
  if (!checks.pass) {
    host.log(`the new template ${id} did not pass its checks. It goes, and the current template stays.`);
    await host.run(["qm", "destroy", id, "--purge"]);
    return { status: "refused", ...kept, checks, ...caches };
  }
  // The new template gets the tag first. Thus a stop between the two commands leaves a current template, and the next refresh takes the newest one.
  await tagTemplate(host, vmid, true);
  if (current != null) await tagTemplate(host, current.vmid, false);
  host.log(`the template ${id} is the current one`);
  return { status: "rebuilt", current: vmid, hours: age, ...(built.runnerVersion === undefined ? {} : { runnerVersion: built.runnerVersion }), checks, ...caches };
}
