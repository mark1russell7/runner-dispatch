import type { KeyObject } from "node:crypto";
import {
  EMPTY_ALARMS,
  EMPTY_MEASURES,
  foldName,
  jobSpans,
  machineFacts,
  machineSpans,
  noteAlarms,
  noteReport,
  parseDispatchSettings,
  parseMachineTimes,
  parseSlotGrant,
  parseTrustRules,
  type AlarmState,
  type ClaimAnswer,
  type DispatchSettings,
  type DispatchStatus,
  type MachineProvider,
  type MachineTimes,
  type MeasureState,
  type PassReport,
  type SlotGrant,
  type TrustRules,
} from "@mark1russell7/runner-dispatch";
import { createFolderProvider, type FolderStore } from "@mark1russell7/runner-dispatch/folder";
import { checkRunnerGroup, createGitHubSource, type GitHubApi, type RunnerGroupCheck } from "@mark1russell7/runner-dispatch/github";
import { createProxmoxProvider, type MachineFiles, type ProxmoxSize, type VmidRange } from "@mark1russell7/runner-dispatch/proxmox";
import { checkPrivileges, createProxmoxClient, isProxmoxToken, proxmoxUrlProblems, type ProxmoxTransport } from "@mark1russell7/runner-dispatch/proxmox-client";
import { lint, realClock } from "@mark1russell7/service";
import type { Clock, Finding, Lifecycle, ProcessPort, Scenario, ServiceBuilder, ServiceDescription } from "@mark1russell7/service";
import { probeServer } from "@mark1russell7/service/http";
import { metrics } from "@opentelemetry/api";
import type { ProcedureHost } from "@procedures/peer";
import { declare, dispatcherFor, loopProblems, PROFILES, withDrain, type LoopTimes, type RoundParts } from "./index.ts";
import { askArbiter, CLAIM_TIMEOUT_MS, type ClaimCall } from "./claims.ts";
import { neededPermissions, routedGitHubApi, type AppCheck, type GitHubApp } from "./app-credential.ts";
import { TOKEN_CREDENTIAL, type GitHubWait } from "./github-calls.ts";
import { hiddenTexts } from "./hidden.ts";
import { emitLogLine, type LogLine } from "./log-line.ts";
import type { Permission } from "./probe.ts";
import { dispatcherModule } from "./procedures.ts";
import { createAlarmPush, type AlarmPush } from "./push.ts";
import { doubleStartWatch, startBook, type DoubleStartWatch, type PeerStarts } from "./starts.ts";
import { isLeaseUrl, LEASE_TIMEOUT_MS, slotLease, type LeaseCall, type LeaseSettings } from "./slot-lease.ts";
import { STATUS_DEFAULT_HOST, statusHost } from "./status-host.ts";
import { claimMetrics, dispatchMetrics, emitAlarmEvent, leftoverRuns, METER_NAME, NO_ALARMS, observeDoubleStarts, slotMetrics, spareMetrics, type AlarmValues, type ClaimMetrics, type DispatchMeter, type DispatchMetrics, type SlotMetrics, type SpareMetrics } from "./telemetry.ts";

export type { LogLine } from "./log-line.ts";

const s = (value: number) => ({ value, unit: "s" });

/** This constant is the format id of the document of a dispatcher program. */
export const PROGRAM_FORMAT = "dispatcher-program/1";

/** This constant is the base URL of the REST API of GitHub, the default of the field `github.url`. */
export const GITHUB_API_URL = "https://api.github.com";

/**
 * These constants are the names of the environment variables of the secrets. No document has a secret.
 * A program with the folder provider needs no token of Proxmox VE. Only a program with the field `push` needs the topic of ntfy.
 * Only a program with the field `slots.lease` needs the token of its box at the host.
 */
export const SECRET_VARIABLES: {
  readonly github: "RUNNER_DISPATCH_GITHUB_TOKEN";
  readonly proxmox: "RUNNER_DISPATCH_PROXMOX_TOKEN";
  readonly ntfy: "RUNNER_DISPATCH_NTFY_TOPIC";
  readonly slots: "RUNNER_DISPATCH_SLOTS_TOKEN";
} = Object.freeze({
  github: "RUNNER_DISPATCH_GITHUB_TOKEN",
  proxmox: "RUNNER_DISPATCH_PROXMOX_TOKEN",
  ntfy: "RUNNER_DISPATCH_NTFY_TOPIC",
  slots: "RUNNER_DISPATCH_SLOTS_TOKEN",
});

/**
 * This constant is the platform of the lint of the declaration: a host with no platform of pods.
 * No probe of a kubelet adds to the windows of the declaration.
 */
export const HOST_SCENARIO: Scenario = { platform: {}, probes: { readiness: s(0), liveness: s(0) } };

/** This constant is the longest time of the check of the runner group, in milliseconds. */
export const GROUP_CHECK_TIMEOUT_MS = 30_000;

/** This record tells how the program reads GitHub. */
export interface ProgramGitHub {
  /** This field is the base URL of the REST API. */
  readonly url: string;
  /** This field is the organization of the runners, or `null` for the runners of each repository. */
  readonly organization: string | null;
  /** This field is the id of the runner group of each new runner. It is `null` without an organization. */
  readonly runnerGroup: number | null;
  /** This field is `true` when the runner group can admit a public repository. */
  readonly publicRepositories: boolean;
  /**
   * This list has the installation of a GitHub App of each owner that has one. The requests of each other owner use the token of the
   * environment. The list is empty for a program with only that token.
   */
  readonly apps: readonly GitHubApp[];
}

/** This record tells how the program makes machines on Proxmox VE. */
export interface ProgramProxmox {
  /** This field is the base URL of the host, for example `https://pve.example:8006`. */
  readonly url: string;
  /** This field is the pool of the machines. */
  readonly pool: string;
  /** This field has the template of each size of a machine. */
  readonly sizes: Readonly<Record<string, ProxmoxSize>>;
  /** This field has the paths of the files in the machine, or `null` for the paths `MACHINE_FILES`. The image of the machine reads them. */
  readonly files: MachineFiles | null;
  /** This field is the range of the VMIDs of the machines, or `null` for the next free VMID of Proxmox VE. */
  readonly vmids: VmidRange | null;
  /** This field is the first three bytes of the MAC address of each machine, or `null` for the MAC address that Proxmox VE gives. */
  readonly macPrefix: string | null;
  /** This field is `false` when the provider does not read the memory of the machines. */
  readonly memory: boolean;
}

/** This record tells where the program writes the folder of each machine. A starter on the host starts each runner from its folder. */
export interface ProgramFolder {
  /** This field is the absolute path of the root folder. */
  readonly root: string;
}

/** This record is the address of the server of the probes. */
export interface ProgramProbes {
  /** This field is the address of the server, for example `127.0.0.1`. */
  readonly host: string;
  /** This field is the port of the server. */
  readonly port: number;
}

/**
 * This record is the address of the read-only HTTP host of the procedures `dispatcher.status` and `dispatcher.alarms`.
 * Bind the loopback address or a private interface only.
 */
export interface ProgramStatus {
  /** This field is the address of the listener. The default is the loopback address `127.0.0.1`. */
  readonly host: string;
  /** This field is the port of the listener. The port 0 takes a free port, for a test. */
  readonly port: number;
}

/** This record is a dispatcher program: each document of a dispatcher, with no secret. */
export interface Program {
  readonly rules: TrustRules;
  readonly times: MachineTimes;
  readonly settings: DispatchSettings;
  readonly loop: LoopTimes;
  /** This field is the name of the profile of the shutdown: `local` or `daemon`. */
  readonly profile: keyof typeof PROFILES;
  /**
   * This optional field is the cap of the drain phase of the profile, in seconds. Without it, the cap of the profile applies: 4 s.
   * The bound of a pass is less than the drain, thus a longer pass needs a longer drain.
   */
  readonly drain?: number;
  /** This field is the path of the stop file. When the file is there, the stop switch is on. */
  readonly stop: string;
  readonly github: ProgramGitHub;
  /** This field tells how the program makes machines on Proxmox VE. It is `null` for a program with the folder provider. */
  readonly proxmox: ProgramProxmox | null;
  /** This field tells where the program writes the folders of the machines. It is `null` for a program with the Proxmox provider. */
  readonly folder: ProgramFolder | null;
  /** This field is the address of the server of the probes, or `null` for no server. */
  readonly probes: ProgramProbes | null;
  /** This field is the address of the read-only HTTP host of the procedures, or `null` for no host. */
  readonly status: ProgramStatus | null;
  /** This field tells where the push of an alarm goes, or `null` for no push. */
  readonly push: ProgramPush | null;
  /** This field tells where the program reads the starts of the other dispatchers, or `null` for no live count of the double starts. */
  readonly doubleStarts: ProgramDoubleStarts | null;
  /** This field tells where the program reads its grant of slots, or `null` for the capacity of the settings only. */
  readonly slots: ProgramSlots | null;
  /** This field tells where the arbiter of the claims is, or `null` for a dispatcher that makes machines with no claim. */
  readonly claims: ProgramClaims | null;
}

/** This record tells where the arbiter of the claims is. */
export interface ProgramClaims {
  /** This field is the base URL of the host with the procedure `claims.take`. */
  readonly url: string;
}

/** This type tells where the program gets the grant of the host: a file, or a live lease from the daemon of the host. */
export type ProgramSlots =
  | {
      /** This field is the absolute path of the file with the document `slot-grant/1`. The program reads it at each pass. */
      readonly file: string;
    }
  | {
      /** This field has the host, the name of the box, the memory of a slot and the state file of the lease. The token of the box is a secret, thus it is not in the document. */
      readonly lease: LeaseSettings;
    };

/** This record names the other dispatchers of the live count of the double starts. */
export interface ProgramDoubleStarts {
  /** This list has the base URL of the status host of each peer, for example `http://192.0.2.7:9465/api`. */
  readonly peers: readonly string[];
}

/** This record tells where the push of an alarm goes. The topic of ntfy is a secret, thus it is not in the document. */
export interface ProgramPush {
  /** This field is the URL of the ntfy server, or `null` for the public server. */
  readonly server: string | null;
}

/** This type is the result of a reader: the value, or the list of the problems. */
export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problems: readonly string[] };

/** This record has the secrets of a program. */
export interface Secrets {
  /** This field is the token of the REST API of GitHub. It is `null` for a program whose owners each have an App. */
  readonly github: string | null;
  /** This map has the private key of each App, by the path of its file. It is absent for a program with no App. */
  readonly appKeys?: ReadonlyMap<string, KeyObject>;
  /** This field is the API token of Proxmox VE, as `USER@REALM!TOKENID=SECRET`. It is `null` for a program with the folder provider. */
  readonly proxmox: string | null;
  /** This field is the topic of ntfy. It is absent or `null` for a program with no field `push`. */
  readonly ntfy?: string | null;
  /** This field is the token of the box at the host of the slots. It is absent or `null` for a program with no field `slots.lease`. */
  readonly slots?: string | null;
}

const PROGRAM_KEYS: readonly string[] = ["format", "rules", "times", "settings", "loop", "profile", "drain", "stop", "github", "proxmox", "folder", "probes", "status", "push", "doubleStarts", "slots", "claims"];

/**
 * This constant is the longest drain of a program, in seconds.
 * With the other phases of the profiles (6 s), the shutdown stays in the 90 s stop time of systemd.
 */
export const MAX_DRAIN = 60;
const FOLDER_KEYS: readonly string[] = ["root"];
const GITHUB_KEYS: readonly string[] = ["url", "organization", "runnerGroup", "publicRepositories", "apps"];
const APP_KEYS: readonly string[] = ["owner", "app", "installation", "key"];
/** This constant is the most Apps of a program. */
export const MAX_APPS = 16;
/** This is the form of the name of a user or of an organization of GitHub. */
const OWNER_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const PROXMOX_KEYS: readonly string[] = ["url", "pool", "sizes", "files", "vmids", "macPrefix", "memory"];
const PROBES_KEYS: readonly string[] = ["host", "port"];
const STATUS_KEYS: readonly string[] = ["host", "port"];
const PUSH_KEYS: readonly string[] = ["server"];
const DOUBLE_STARTS_KEYS: readonly string[] = ["peers"];
const SLOTS_KEYS: readonly string[] = ["file", "lease"];
const LEASE_KEYS: readonly string[] = ["url", "box", "slotMb", "state"];
/** These are the characters of the token of a box: 32 to 1,024 printable ASCII characters, with no space. */
const BOX_TOKEN = /^[!-~]{32,1024}$/;
const CLAIMS_KEYS: readonly string[] = ["url"];
/** This constant is the most peers of the live count of the double starts. */
export const MAX_PEERS = 8;
/** These are the characters of a topic of ntfy that the procedure `notify.send` takes. */
const NTFY_TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const LOOP_KEYS: readonly string[] = ["sleep", "bound", "retry", "retryMax", "close"];
const GITHUB_TOKEN = /^[!-~]{1,1024}$/;

/** This function tells if a value can be a token of GitHub: 1 to 1,024 printable ASCII characters, with no space. */
export function isGitHubToken(value: unknown): value is string {
  return typeof value === "string" && GITHUB_TOKEN.test(value);
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const isWhole = (value: unknown, low: number, high: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= low && value <= high;

/** This function gives a problem for each key of a record that the list does not have. */
const unknownKeys = (record: Readonly<Record<string, unknown>>, keys: readonly string[], where: string): string[] =>
  Object.keys(record)
    .filter((key) => !keys.includes(key))
    .map((key) => `The ${where} has the unknown field ${JSON.stringify(key.slice(0, 40))}.`);

/** This function gives the problems of a document of a part, each with the name of the part. */
const within = (part: string, problems: readonly string[]): string[] => problems.map((problem) => `${part}: ${problem}`);

function readApps(value: unknown, problems: string[]): readonly GitHubApp[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_APPS) {
    problems.push(`The field github.apps is not a list of 1 to ${String(MAX_APPS)} Apps.`);
    return [];
  }
  const apps = value.map((each: unknown, index): GitHubApp => {
    const where = `field github.apps[${String(index)}]`;
    const record = isRecord(each) ? each : {};
    if (!isRecord(each)) problems.push(`The ${where} is not an object.`);
    else {
      problems.push(...unknownKeys(record, APP_KEYS, where));
      if (typeof record["owner"] !== "string" || !OWNER_NAME.test(record["owner"])) problems.push(`The ${where}.owner is not a name of GitHub.`);
      if (!isWhole(record["app"], 1, Number.MAX_SAFE_INTEGER)) problems.push(`The ${where}.app is not the id of an App: a whole number from 1.`);
      if (!isWhole(record["installation"], 1, Number.MAX_SAFE_INTEGER)) problems.push(`The ${where}.installation is not the id of an installation: a whole number from 1.`);
      // The value is not in the text: a key in place of its path is a usual mistake.
      if (!isAbsolutePath(record["key"])) problems.push(`The ${where}.key is not the absolute path of the key file.`);
    }
    return { owner: String(record["owner"]), app: Number(record["app"]), installation: Number(record["installation"]), key: String(record["key"]) };
  });
  const owners = apps.map((each) => foldName(each.owner));
  if (new Set(owners).size !== owners.length) problems.push("The field github.apps has two Apps for one owner.");
  return apps;
}

/** This function gives the owners whose paths the program reads: the organization, and the owner of each served repository. */
const ownersOf = (organization: string | null, repositories: readonly string[]): ReadonlySet<string> =>
  new Set([...(organization === null ? [] : [organization]), ...repositories.map((each) => each.split("/")[0] ?? "")].map(foldName));

/**
 * This function tells if a program needs the token of the environment: when one of its owners has no App.
 *
 * @param program - The program
 * @returns `true` when the program needs the token
 */
export function needsGitHubToken({ github, rules }: Pick<Program, "github" | "rules">): boolean {
  const apps = new Set(github.apps.map((each) => foldName(each.owner)));
  return [...ownersOf(github.organization, rules.repositories)].some((owner) => !apps.has(owner));
}

function readGitHub(value: unknown, problems: string[]): ProgramGitHub | null {
  if (!isRecord(value)) {
    problems.push("The field github is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, GITHUB_KEYS, "field github"));
  const url = value["url"] ?? GITHUB_API_URL;
  if (typeof url !== "string" || !/^https:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(url)) problems.push("The field github.url is not an https URL with no query and no user.");
  const organization = value["organization"] ?? null;
  if (organization !== null && (typeof organization !== "string" || !OWNER_NAME.test(organization))) {
    problems.push("The field github.organization is not a name of GitHub.");
  }
  const runnerGroup = value["runnerGroup"] ?? null;
  if (organization !== null && !isWhole(runnerGroup, 1, Number.MAX_SAFE_INTEGER)) {
    problems.push("The field github.runnerGroup is not a whole number from 1. A program with an organization names its runner group.");
  }
  if (organization === null && runnerGroup !== null) problems.push("The field github.runnerGroup has no organization. A runner of a repository is in its default group.");
  const publicRepositories = value["publicRepositories"] ?? false;
  if (typeof publicRepositories !== "boolean") problems.push("The field github.publicRepositories is not true or false.");
  return {
    url: String(url).replace(/\/+$/, ""),
    organization: typeof organization === "string" ? organization : null,
    runnerGroup: typeof runnerGroup === "number" ? runnerGroup : null,
    publicRepositories: publicRepositories === true,
    apps: readApps(value["apps"], problems),
  };
}

function readProxmox(value: unknown, problems: string[]): ProgramProxmox | null {
  if (!isRecord(value)) {
    problems.push("The field proxmox is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, PROXMOX_KEYS, "field proxmox"));
  problems.push(...within("proxmox.url", proxmoxUrlProblems(value["url"])));
  if (typeof value["pool"] !== "string") problems.push("The field proxmox.pool is not a text.");
  if (!isRecord(value["sizes"])) problems.push("The field proxmox.sizes is not an object.");
  const files = value["files"] ?? null;
  if (files !== null && !isRecord(files)) problems.push("The field proxmox.files is not an object.");
  const vmids = value["vmids"] ?? null;
  if (vmids !== null && !isRecord(vmids)) problems.push("The field proxmox.vmids is not an object.");
  const macPrefix = value["macPrefix"] ?? null;
  if (macPrefix !== null && typeof macPrefix !== "string") problems.push("The field proxmox.macPrefix is not a text.");
  const memory = value["memory"] ?? true;
  if (typeof memory !== "boolean") problems.push("The field proxmox.memory is not true or false.");
  return {
    url: String(value["url"]),
    pool: String(value["pool"]),
    sizes: (isRecord(value["sizes"]) ? value["sizes"] : {}) as Readonly<Record<string, ProxmoxSize>>,
    files: isRecord(files) ? (files as unknown as MachineFiles) : null,
    vmids: isRecord(vmids) ? (vmids as unknown as VmidRange) : null,
    macPrefix: typeof macPrefix === "string" ? macPrefix : null,
    memory: memory !== false,
  };
}

/** This function tells if a value is an absolute path of POSIX or of Windows. */
const isAbsolutePath = (value: unknown): value is string => typeof value === "string" && (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value));

function readFolder(value: unknown, problems: string[]): ProgramFolder | null {
  if (!isRecord(value)) {
    problems.push("The field folder is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, FOLDER_KEYS, "field folder"));
  if (!isAbsolutePath(value["root"])) problems.push("The field folder.root is not an absolute path.");
  return { root: String(value["root"]) };
}

function readProbes(value: unknown, problems: string[]): ProgramProbes | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    problems.push("The field probes is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, PROBES_KEYS, "field probes"));
  const host = value["host"] ?? "127.0.0.1";
  if (typeof host !== "string" || !/^[A-Za-z0-9.:-]{1,253}$/.test(host)) problems.push("The field probes.host is not a host name or an address.");
  if (!isWhole(value["port"], 1, 65_535)) problems.push("The field probes.port is not a port from 1 to 65535.");
  return { host: String(host), port: Number(value["port"]) };
}

function readStatus(value: unknown, problems: string[]): ProgramStatus | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    problems.push("The field status is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, STATUS_KEYS, "field status"));
  const host = value["host"] ?? STATUS_DEFAULT_HOST;
  if (typeof host !== "string" || !/^[A-Za-z0-9.:-]{1,253}$/.test(host)) problems.push("The field status.host is not a host name or an address.");
  else if (host === "0.0.0.0" || host === "::") problems.push("The field status.host takes each interface. Give the loopback address or the address of a private interface.");
  if (!isWhole(value["port"], 0, 65_535)) problems.push("The field status.port is not a port from 0 to 65535.");
  return { host: String(host), port: Number(value["port"]) };
}

function readPush(value: unknown, problems: string[]): ProgramPush | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    problems.push("The field push is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, PUSH_KEYS, "field push"));
  const server = value["server"] ?? null;
  if (server !== null && (typeof server !== "string" || !/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(server))) {
    problems.push("The field push.server is not an http or https URL with no query and no user.");
  }
  return { server: typeof server === "string" ? server.replace(/\/+$/, "") : null };
}

/** This function tells if a value is the base URL of a procedures host: an http or https URL with no query and no user. */
const isHostUrl = (value: unknown): value is string => typeof value === "string" && /^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(value);

function readDoubleStarts(value: unknown, problems: string[]): ProgramDoubleStarts | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    problems.push("The field doubleStarts is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, DOUBLE_STARTS_KEYS, "field doubleStarts"));
  const peers: readonly unknown[] = Array.isArray(value["peers"]) ? value["peers"] : [];
  if (peers.length < 1 || peers.length > MAX_PEERS || !peers.every(isHostUrl)) {
    problems.push(`The field doubleStarts.peers is not a list of 1 to ${MAX_PEERS} http or https URLs with no query and no user.`);
  }
  return { peers: peers.map((peer) => String(peer).replace(/\/+$/, "")) };
}

function readSlots(value: unknown, problems: string[]): ProgramSlots | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    problems.push("The field slots is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, SLOTS_KEYS, "field slots"));
  if (value["lease"] === undefined) {
    if (!isAbsolutePath(value["file"])) problems.push("The field slots.file is not an absolute path.");
    return { file: String(value["file"]) };
  }
  if (value["file"] !== undefined) problems.push("The field slots has a file and a lease. Give one of the two.");
  const lease = value["lease"];
  if (!isRecord(lease)) {
    problems.push("The field slots.lease is not an object.");
    return null;
  }
  problems.push(...unknownKeys(lease, LEASE_KEYS, "field slots.lease"));
  if (!isLeaseUrl(lease["url"])) problems.push("The field slots.lease.url is not an https URL, or an http URL with a private address. The token of the box goes there.");
  if (typeof lease["box"] !== "string" || lease["box"].trim() !== lease["box"] || lease["box"] === "" || lease["box"].length > 200) problems.push("The field slots.lease.box is not a name of 1 to 200 characters.");
  if (!isWhole(lease["slotMb"], 1, 1_000_000)) problems.push("The field slots.lease.slotMb is not a whole number of MiB from 1.");
  if (!isAbsolutePath(lease["state"])) problems.push("The field slots.lease.state is not an absolute path.");
  return { lease: { url: String(lease["url"]).replace(/\/+$/, ""), box: String(lease["box"]), slotMb: Number(lease["slotMb"]), state: String(lease["state"]) } };
}

/** This function gives a problem for each size of Proxmox VE that needs more memory than one slot. The host then counts too little for a machine. */
const slotProblems = (slots: ProgramSlots | null, sizes: readonly string[], proxmox: ProgramProxmox | null): string[] => {
  if (slots === null || !("lease" in slots) || proxmox === null) return [];
  const { slotMb } = slots.lease;
  return sizes.flatMap((size) => {
    const memory = proxmox.sizes[size]?.memory;
    return typeof memory === "number" && memory > slotMb ? [`The size ${size} has ${String(memory)} MiB, more than the field slots.lease.slotMb (${String(slotMb)}).`] : [];
  });
};

function readClaims(value: unknown, problems: string[]): ProgramClaims | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    problems.push("The field claims is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, CLAIMS_KEYS, "field claims"));
  if (!isHostUrl(value["url"])) problems.push("The field claims.url is not an http or https URL with no query and no user.");
  return { url: String(value["url"]).replace(/\/+$/, "") };
}

/** This function reads the text of a grant. It throws for a text that is not a grant, and the dispatcher then keeps the grant that it has. */
function grantOf(text: string): SlotGrant {
  const read = parseSlotGrant(JSON.parse(text));
  if (!read.ok) throw new TypeError(read.problems.join(" "));
  return read.grant;
}

function readLoop(value: unknown, problems: string[]): LoopTimes | null {
  if (!isRecord(value)) {
    problems.push("The field loop is not an object.");
    return null;
  }
  problems.push(...unknownKeys(value, LOOP_KEYS, "field loop"));
  return value as unknown as LoopTimes;
}

/**
 * This function reads the document of a dispatcher program. The document has each document of a dispatcher, and no secret.
 *
 * - The fields `rules`, `times` and `settings` are the documents `trust-rules/1`, `machine-times/1` and `dispatch-settings/1`.
 * - The field `loop` has the times of the loop. They keep the time `pass` of the machines.
 * - The document has one provider: the field `proxmox` or the field `folder`.
 * - Proxmox VE has a template for each size of the settings.
 * - A program with Proxmox VE and with `settings.peers` has its own range `proxmox.vmids`. Thus it does not see the machines of a peer.
 *
 * @param value - The parsed JSON of the document
 * @returns The program, or each problem
 */
export function parseProgram(value: unknown): Result<Program> {
  if (!isRecord(value)) return { ok: false, problems: ["The document is not an object."] };
  const problems: string[] = [];
  if (value["format"] !== PROGRAM_FORMAT) problems.push(`The field format is not "${PROGRAM_FORMAT}".`);
  problems.push(...unknownKeys(value, PROGRAM_KEYS, "document"));
  const rules = parseTrustRules(value["rules"]);
  if (!rules.ok) problems.push(...within("rules", rules.problems));
  const times = parseMachineTimes(value["times"]);
  if (!times.ok) problems.push(...within("times", times.problems));
  const settings = parseDispatchSettings(value["settings"]);
  if (!settings.ok) problems.push(...within("settings", settings.problems));
  else if (settings.settings.firstFile !== undefined && !isAbsolutePath(settings.settings.firstFile)) problems.push("settings: The field firstFile is not an absolute path.");
  const loop = readLoop(value["loop"], problems);
  if (loop !== null && times.ok) problems.push(...within("loop", loopProblems(loop, times.times.pass)));
  const profile = value["profile"];
  if (profile !== "local" && profile !== "daemon") problems.push('The field profile is not "local" or "daemon".');
  const drain = value["drain"];
  if (drain !== undefined && (typeof drain !== "number" || !Number.isFinite(drain) || drain <= 0 || drain > MAX_DRAIN)) {
    problems.push(`The field drain is not a number above 0 and at most ${MAX_DRAIN}: ${typeof drain === "number" ? String(drain) : `a value of the type ${typeof drain}`}.`);
  } else if (typeof drain === "number" && loop !== null && !(loop.bound < drain)) {
    problems.push(`The field drain (${drain} s) is not more than the time loop.bound (${loop.bound} s). The drain can cut a pass.`);
  }
  const stop = value["stop"];
  if (!isAbsolutePath(stop)) problems.push("The field stop is not an absolute path.");
  const github = readGitHub(value["github"], problems);
  const hasProxmox = value["proxmox"] !== undefined;
  const hasFolder = value["folder"] !== undefined;
  if (!hasProxmox && !hasFolder) problems.push("The document has no provider. Give the field proxmox or the field folder.");
  if (hasProxmox && hasFolder) problems.push("The document has two providers. Give the field proxmox or the field folder, not the two.");
  const proxmox = hasProxmox ? readProxmox(value["proxmox"], problems) : null;
  const folder = hasFolder ? readFolder(value["folder"], problems) : null;
  const probes = readProbes(value["probes"], problems);
  const status = readStatus(value["status"], problems);
  if (status !== null && probes !== null && status.port !== 0 && status.port === probes.port) {
    problems.push(`The field status.port is the port of the probes: ${status.port}. Give each server its own port.`);
  }
  const push = readPush(value["push"], problems);
  const doubleStarts = readDoubleStarts(value["doubleStarts"], problems);
  const slots = readSlots(value["slots"], problems);
  const claims = readClaims(value["claims"], problems);
  if (settings.ok && settings.settings.spares !== undefined && !hasProxmox) problems.push("The settings have the field spares, but the document has no field proxmox. Only Proxmox VE makes spares.");
  if (settings.ok) problems.push(...slotProblems(slots, settings.settings.sizes, proxmox));
  if (settings.ok && proxmox !== null) {
    for (const size of settings.settings.sizes) {
      if (!Object.hasOwn(proxmox.sizes, size)) problems.push(`The size ${size} of the settings has no template in the field proxmox.sizes.`);
    }
    if ((settings.settings.peers ?? []).length > 0 && proxmox.vmids === null) {
      problems.push("The settings have the field peers, but there is no field proxmox.vmids. Give each dispatcher its own range of VMIDs.");
    }
  }
  if (github !== null && rules.ok) {
    const owners = ownersOf(github.organization, rules.rules.repositories);
    for (const { owner } of github.apps) {
      if (OWNER_NAME.test(owner) && !owners.has(foldName(owner))) problems.push(`The field github.apps has an App for ${owner}, but the program serves no repository of ${owner}.`);
    }
  }
  if (problems.length > 0 || !rules.ok || !times.ok || !settings.ok || loop === null || github === null) return { ok: false, problems };
  return {
    ok: true,
    value: {
      rules: rules.rules,
      times: times.times,
      settings: settings.settings,
      loop,
      profile: profile as Program["profile"],
      ...(typeof drain === "number" ? { drain } : {}),
      stop: String(stop),
      github,
      proxmox,
      folder,
      probes,
      status,
      push,
      doubleStarts,
      slots,
      claims,
    },
  };
}

/** This record tells which secrets of the environment a program needs. */
export interface SecretNeeds {
  /** This field is `false` when each owner of the program has an App, thus the program needs no token of GitHub. The default is `true`. */
  readonly github?: boolean;
  /** This field is `true` when the program needs the token of Proxmox VE. */
  readonly proxmox: boolean;
  /** This field is `true` when the program needs the topic of ntfy. */
  readonly ntfy?: boolean;
  /** This field is `true` when the program needs the token of its box at the host of the slots. */
  readonly slots?: boolean;
}

/**
 * This function reads the secrets from the environment. The text of a problem names the variable, and it has no value.
 * When the program does not need the token of Proxmox VE, the function does not read its variable.
 *
 * @param env - The environment of the process
 * @param needs - The secrets that the program needs. The default needs the two tokens.
 * @returns The secrets, or each problem
 */
export function readSecrets(env: Readonly<Record<string, string | undefined>>, needs: SecretNeeds = { proxmox: true }): Result<Secrets> {
  const github = needs.github === false ? null : env[SECRET_VARIABLES.github];
  const proxmox = needs.proxmox ? env[SECRET_VARIABLES.proxmox] : null;
  const problems: string[] = [];
  if (github === undefined || github === "") problems.push(`The variable ${SECRET_VARIABLES.github} is not set.`);
  else if (github !== null && !isGitHubToken(github)) problems.push(`The variable ${SECRET_VARIABLES.github} is not a token: it has a space, a line break or a character that is not ASCII.`);
  if (proxmox === undefined || proxmox === "") problems.push(`The variable ${SECRET_VARIABLES.proxmox} is not set.`);
  else if (proxmox !== null && !isProxmoxToken(proxmox)) problems.push(`The variable ${SECRET_VARIABLES.proxmox} is not of the form USER@REALM!TOKENID=SECRET.`);
  const ntfy = needs.ntfy === true ? env[SECRET_VARIABLES.ntfy] : null;
  if (ntfy === undefined || ntfy === "") problems.push(`The variable ${SECRET_VARIABLES.ntfy} is not set.`);
  else if (ntfy !== null && !NTFY_TOPIC.test(ntfy)) problems.push(`The variable ${SECRET_VARIABLES.ntfy} is not a topic of ntfy: 1 to 64 letters, digits, "_" or "-".`);
  const slots = needs.slots === true ? env[SECRET_VARIABLES.slots] : null;
  if (slots === undefined || slots === "") problems.push(`The variable ${SECRET_VARIABLES.slots} is not set.`);
  else if (slots !== null && !BOX_TOKEN.test(slots)) problems.push(`The variable ${SECRET_VARIABLES.slots} is not a token of 32 to 1,024 printable characters with no space.`);
  if (problems.length > 0 || github === undefined || proxmox === undefined || ntfy === undefined || slots === undefined) return { ok: false, problems };
  return { ok: true, value: { github, proxmox, ...(ntfy === null ? {} : { ntfy }), ...(slots === null ? {} : { slots }) } };
}

/** This record has the options of the client of one App. */
export interface AppGitHubOptions {
  /** This field is the base URL of the REST API. */
  readonly url: string;
  readonly app: GitHubApp;
  /** This field is the private key of the App. */
  readonly key: KeyObject;
  /** This function gives the wall time, in milliseconds of the Unix epoch. */
  readonly wall: () => number;
  /** This function gets each wait for the rate of GitHub one time, with the name of the credential. */
  readonly onWait: (wait: GitHubWait, credential: string) => void;
  /** This function gets each JWT and each token, before the client sends it. */
  readonly onSecret: (text: string) => void;
}

/** This record is the client of one App. */
export interface AppGitHub {
  /** This field is the GitHub API with the token of the installation. */
  readonly api: GitHubApi<AbortSignal>;
  /** This function checks the installation: its account, its permissions, and that it gets a token. */
  check(needed: readonly Permission[], signal: AbortSignal): Promise<AppCheck>;
}

/** These are the ports of a program: the clients of the two APIs, the stop file, the log, and the parts of a test. */
export interface ProgramPorts {
  /** This function makes the client of the REST API of GitHub. The client gives each wait for the rate to `onWait`, one time. */
  readonly github: (options: { readonly url: string; readonly token: string; readonly onWait: (wait: GitHubWait) => void }) => GitHubApi<AbortSignal>;
  /** This function makes the client of the REST API of GitHub for one App. The program uses it only with the field `github.apps`. */
  readonly githubApp: (options: AppGitHubOptions) => AppGitHub;
  /** This function reads the text of the key file of an App. It throws when others than the owner have access to the file. */
  readonly appKey: (path: string) => Promise<string>;
  /** This function gets each secret that the program makes while it operates. The output of the command then hides the secret. */
  readonly secret?: ((text: string) => void) | undefined;
  /** This function makes the transport of the client of Proxmox VE, for its base URL. */
  readonly proxmox: (url: string) => ProxmoxTransport<AbortSignal>;
  /** This function makes the store of the folder provider, for its root folder. */
  readonly folders: (root: string) => FolderStore<AbortSignal>;
  /** This function tells if the stop file is there. */
  readonly exists: (path: string) => Promise<boolean>;
  /** This function reads the text of the first list. It gives `null` when the file is not there. The program uses it only for settings with the field `firstFile`. */
  readonly firstList: (path: string, signal: AbortSignal) => Promise<string | null>;
  /** This function reads the text of the grant of slots. It throws when the file is not there. The program uses it only with the field `slots`. */
  readonly slotGrant: (path: string, signal: AbortSignal) => Promise<string>;
  /** This function sends a report of the lease to the host. The default is an HTTP call. The program uses it only with the field `slots.lease`. */
  readonly slotReport?: LeaseCall | undefined;
  /** This function writes one line of the log. The program also writes each line of the service as an OpenTelemetry log record. */
  readonly log: (line: LogLine) => void;
  /** This meter is for a test. The default is the meter of the one OpenTelemetry context of the process. */
  readonly meter?: DispatchMeter | undefined;
  /** This clock is for a test. The default is the clock of the platform. */
  readonly clock?: Clock | undefined;
  /** This function is for a test. It gives the wall time in milliseconds of the Unix epoch. The default is `Date.now`. */
  readonly wall?: (() => number) | undefined;
  /** This function is for a test. It reads the starts of one peer. The default is a call over HTTP. */
  readonly peerStarts?: PeerStarts | undefined;
  /** This function asks the arbiter for a claim. The default is an HTTP call. The program uses it only with the field `claims`. */
  readonly claim?: ClaimCall | undefined;
  /** This process is for a test. The default is the process of Node.js. */
  readonly process?: ProcessPort | undefined;
  /** This function is for a test. It gives the random numbers of the jitter. */
  readonly random?: (() => number) | undefined;
  /** This function is for a test. It gives the last part of the name of a new machine. */
  readonly suffix?: (() => string) | undefined;
  /** This signal is for a test. It stops the check of the runner group and of the privileges. The default is a timeout of `GROUP_CHECK_TIMEOUT_MS`. */
  readonly signal?: AbortSignal | undefined;
}

/** This record is a prepared program: the builder of the service, its declaration, the findings of its lint and the parts of a round. */
export interface Prepared {
  readonly builder: ServiceBuilder;
  /** This field has the parts of the dispatcher for `round`. The service and a round use the same source, provider and log. */
  readonly parts: RoundParts;
  readonly description: ServiceDescription;
  readonly findings: readonly Finding[];
  /** This field is the result of the check of the runner group, or `null` without an organization. */
  readonly group: RunnerGroupCheck | null;
  /** This function gives the value of each alarm after the last pass. The procedure `dispatcher.alarms` reads it. */
  readonly alarms: () => AlarmValues;
  /** This function waits until each push of an alarm that started has its end. */
  readonly pushes: () => Promise<void>;
  /** This field is the live count of the double starts, or `null` for a program with no field `doubleStarts`. */
  readonly doubleStarts: DoubleStartWatch | null;
  /** This field is the read-only HTTP host of the procedures, or `null` for a program with no field `status`. The service starts it. */
  readonly status: ProcedureHost | null;
}

/**
 * This function tells if a pass did something. A log keeps only these passes and the passes that change a count or a fault.
 * The counts are those of the waits and of the other dispatchers. The fault is that of the first list or of the grant.
 * A log also keeps a pass that holds back other runs than the pass before it.
 */
const busy = (report: PassReport): boolean =>
  report.stopped !== false ||
  report.cut ||
  report.steps.length + report.adopted.length + report.destroys.length + report.removals.length + report.made.length + report.failures.length + (report.claims ?? []).length > 0;

/** This function gives the faults of the first list and of the grant of a pass as one text. The number of the grant and the counts of the spares are a part, thus each change of them is in the log. */
const quietFault = ({ first, slots, spares }: PassReport): string =>
  [
    ...(first === undefined ? [] : [`${String(first.bad)} ${first.error ?? ""}`]),
    ...(slots === undefined ? [] : [`${String(slots.grant?.epoch)}.${String(slots.grant?.seq)} ${slots.error ?? ""}`]),
    ...(spares === undefined ? [] : [`${String(spares.wanted)} ${String(spares.ready)} ${String(spares.total)}`]),
  ].join("\n");

/** This function gives each text that no log record can have: the secrets, and the secret part of a token of Proxmox VE. */
const secretTexts = ({ github, proxmox, ntfy, slots }: Secrets): string[] =>
  [github, proxmox, proxmox?.slice(proxmox.indexOf("=") + 1), ntfy, slots].filter((text) => typeof text === "string" && text !== "") as string[];

/** This function makes the client of an App. A program with no key of the App gets no client. */
const openApp = (program: Program, app: GitHubApp, secrets: Secrets, ports: ProgramPorts, onWait: AppGitHubOptions["onWait"], onSecret: (text: string) => void): AppGitHub => {
  const key = secrets.appKeys?.get(app.key);
  if (key === undefined) throw new Error(`The program has no key of the App ${String(app.app)} from ${app.key}.`);
  return ports.githubApp({ url: program.github.url, app, key, wall: ports.wall ?? Date.now, onWait, onSecret });
};

/** This function gives the reader of the slots of a program: from the file or from the lease. It gives `null` for a lease with no token. */
const readerOf = ({ slots, loop }: Program, secrets: Secrets, ports: ProgramPorts): RoundParts["slots"] | null => {
  if (slots === null) return undefined;
  if ("file" in slots) return async (signal) => grantOf(await ports.slotGrant(slots.file, signal));
  const token = secrets.slots ?? null;
  if (token === null) return null;
  // A silent host must not stop the work in the slots that the dispatcher has. Thus the reports take one half of the bound of a pass at most.
  const timeout = Math.max(1, Math.min(LEASE_TIMEOUT_MS, Math.floor(loop.bound * 500)));
  return slotLease(slots.lease, { token, timeout, call: ports.slotReport, meter: ports.meter });
};

/** This function gives the text of an error, for a problem. */
const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * This function prepares a program. It starts nothing, and it sends only the requests of the check of the runner group.
 *
 * - With an organization, it checks that the runner group admits only the served repositories, before the first pass.
 * - It declares the service, and it examines the declaration with `lint()` on a host with no platform of pods.
 * - A check that fails, an option that a part refuses and a rule that the declaration violates are each a problem.
 *
 * @param program - The program
 * @param secrets - The two secrets
 * @param ports - The ports of the program
 * @returns The prepared program, or each problem
 * @throws Error when GitHub does not answer the check of the runner group. The text of the error has no secret.
 */
export async function prepareProgram(program: Program, secrets: Secrets, ports: ProgramPorts): Promise<Result<Prepared>> {
  const hidden = hiddenTexts(secretTexts(secrets));
  /** This function writes a line of the service to the log of the program and as a log record. */
  const log = (line: LogLine): void => {
    ports.log(line);
    emitLogLine(line, program.settings.prefix, hidden.list());
  };
  const clock = ports.clock ?? realClock;
  const onWait = (wait: GitHubWait, credential: string): void => log({ event: "github-wait", wait, credential });
  const onSecret = (text: string): void => {
    hidden.add(text);
    ports.secret?.(text);
  };
  const needsToken = needsGitHubToken(program);
  if (needsToken && secrets.github === null) return { ok: false, problems: [`The variable ${SECRET_VARIABLES.github} is not set.`] };
  const tokenApi = needsToken && secrets.github !== null ? ports.github({ url: program.github.url, token: secrets.github, onWait: (wait) => onWait(wait, TOKEN_CREDENTIAL) }) : null;
  const { apps } = program.github;
  // Each owner has its own client. Thus each installation has its own stored answers and its own wait for the rate.
  const api =
    apps.length === 0 && tokenApi !== null ? tokenApi : routedGitHubApi(new Map(apps.map((app) => [app.owner, openApp(program, app, secrets, ports, onWait, onSecret).api])), tokenApi);
  let group: RunnerGroupCheck | null = null;
  if (program.github.organization !== null && program.github.runnerGroup !== null) {
    const signal = ports.signal ?? AbortSignal.timeout(GROUP_CHECK_TIMEOUT_MS);
    group = await checkRunnerGroup(
      api,
      program.github.organization,
      program.github.runnerGroup,
      { served: program.rules.repositories, publicRepositories: program.github.publicRepositories },
      signal,
    );
    ports.log({ event: "runner-group", check: group });
    if (!group.pass) return { ok: false, problems: group.problems.map((problem) => `The runner group ${program.github.runnerGroup}: ${problem}`) };
  }

  let builder: ServiceBuilder;
  let parts: RoundParts;
  let waits = -1;
  let leftovers = "";
  let fault = "";
  let measures: MeasureState = EMPTY_MEASURES;
  let alarms: AlarmState = EMPTY_ALARMS;
  let values: AlarmValues = NO_ALARMS;
  // The first pass makes the instruments: `run()` sets the meter provider after this function. The API of the metrics
  // gives a meter with no effect before that, and such a meter stays with no effect.
  let recorder: DispatchMetrics | null = null;
  let slotRecorder: SlotMetrics | null = null;
  let claimRecorder: ClaimMetrics | null = null;
  let spareRecorder: SpareMetrics | null = null;
  const problem = (text: string): void => log({ event: "problem", text });
  let push: AlarmPush | null = null;
  let host: ProcedureHost | null = null;
  const book = startBook();
  const watch = program.doubleStarts === null ? null : doubleStartWatch({ peers: program.doubleStarts.peers, own: book, read: ports.peerStarts, problem });
  if (program.push !== null) {
    const topic = secrets.ntfy ?? null;
    if (topic === null) return { ok: false, problems: [`The variable ${SECRET_VARIABLES.ntfy} is not set.`] };
    // The push writes its own error record. Thus the line of the problem goes only to the log.
    push = createAlarmPush({ topic, server: program.push.server, prefix: program.settings.prefix, onFailure: (text) => ports.log({ event: "problem", text }) });
  }
  try {
    let provider: MachineProvider<AbortSignal>;
    if (program.proxmox !== null) {
      if (secrets.proxmox === null) return { ok: false, problems: [`The variable ${SECRET_VARIABLES.proxmox} is not set.`] };
      const client = createProxmoxClient({ url: program.proxmox.url, token: secrets.proxmox, transport: ports.proxmox(program.proxmox.url) });
      provider = createProxmoxProvider({
        api: client,
        pool: program.proxmox.pool,
        sizes: program.proxmox.sizes,
        ...(program.proxmox.files === null ? {} : { files: program.proxmox.files }),
        ...(program.proxmox.vmids === null ? {} : { vmids: program.proxmox.vmids }),
        ...(program.proxmox.macPrefix === null ? {} : { macPrefix: program.proxmox.macPrefix }),
        memory: program.proxmox.memory,
        problem,
      });
    } else if (program.folder !== null) {
      provider = createFolderProvider({ store: ports.folders(program.folder.root), problem });
    } else {
      return { ok: false, problems: ["The program has no provider."] };
    }
    const source = createGitHubSource({
      api,
      partial: (list) => log({ event: "partial-run-list", list }),
      partialJobs: (list) => log({ event: "partial-job-list", list }),
      ...(program.github.organization === null ? {} : { organization: program.github.organization }),
      ...(program.github.runnerGroup === null ? {} : { runnerGroup: program.github.runnerGroup }),
    });
    const slots = readerOf(program, secrets, ports);
    if (slots === null) return { ok: false, problems: [`The variable ${SECRET_VARIABLES.slots} is not set.`] };
    const arbiter = program.claims?.url;
    const askClaim = ports.claim ?? askArbiter;
    // A pass waits for the claims. Thus the time limit is not more than one half of the time of a pass.
    const claimLimit = Math.min(CLAIM_TIMEOUT_MS, program.times.pass * 500);
    parts = {
      rules: program.rules,
      times: program.times,
      settings: program.settings,
      source,
      provider,
      stopped: () => ports.exists(program.stop),
      firstList: ports.firstList,
      slots,
      // The dispatcher examines the shape of the answer.
      claim: arbiter === undefined ? undefined : async (request, signal) => (await askClaim(arbiter, request, signal, claimLimit)) as ClaimAnswer,
      onReport: (report) => {
        // Each pass goes into the measures. A record goes to the log when its machine or its job is complete.
        const note = noteReport(measures, report);
        const facts = machineFacts(measures, note);
        measures = note.state;
        const alarm = noteAlarms(alarms, report);
        alarms = alarm.state;
        values = alarm.values;
        const machines = note.machines.map((record) => ({ record, spans: machineSpans(record) }));
        const finished = note.jobs.map((record) => ({ record, spans: jobSpans(record) }));
        if (recorder === null) {
          recorder = dispatchMetrics(ports.meter, program.settings.capacity);
          if (watch !== null) observeDoubleStarts(ports.meter ?? metrics.getMeter(METER_NAME), () => watch.last());
        }
        recorder.record(facts, alarm, {
          report,
          seconds: (clock.now() - report.at) / 1000,
          machines: machines.map(({ record, spans }) => ({ size: record.size, spans })),
          jobs: finished.map(({ spans }) => spans),
        });
        if (report.slots !== undefined) {
          slotRecorder ??= slotMetrics(program.settings.prefix, ports.meter);
          slotRecorder.record(report.slots);
        }
        if (report.claims !== undefined) {
          claimRecorder ??= claimMetrics(program.settings.prefix, ports.meter);
          claimRecorder.record(report.claims);
        }
        if (report.spares !== undefined) {
          spareRecorder ??= spareMetrics(ports.meter);
          spareRecorder.record(report.spares);
        }
        for (const change of alarm.changes) {
          log({ event: "alarm", alarm: change });
          emitAlarmEvent(change, program.settings.prefix);
        }
        push?.note(alarm, report.at);
        book.note(note);
        watch?.note(report.at);
        for (const { record, spans } of machines) log({ event: "machine-measure", record, spans });
        for (const { record, spans } of finished) log({ event: "job-measure", record, spans });
        if (note.peers !== undefined) log({ event: "peer-measure", record: note.peers });
        const nextFault = quietFault(report);
        const nextLeftovers = leftoverRuns(report.waits).join(" ");
        if (!busy(report) && report.waits.length === waits && nextLeftovers === leftovers && nextFault === fault && note.peers === undefined) return;
        leftovers = nextLeftovers;
        waits = report.waits.length;
        fault = nextFault;
        // A read of the memory goes to the record of its machine, not to the line of the pass.
        const { lives, jobs, memory: _memory, ...rest } = report;
        log({ event: "pass", report: rest, machines: lives.length, jobs: jobs.length });
      },
      clock: ports.clock,
      wall: ports.wall,
      suffix: ports.suffix,
    };
    // The host of the procedures reads the same dispatcher as the loop. Thus a status tells the state of the last pass.
    const dispatcher = program.status === null ? undefined : dispatcherFor(parts);
    builder = declare({
      ...parts,
      dispatcher,
      loop: program.loop,
      profile: program.drain === undefined ? PROFILES[program.profile] : withDrain(PROFILES[program.profile], program.drain),
      onError: (error, failures) => log({ event: "pass-failed", failures, text: textOf(error) }),
      random: ports.random,
    });
    if (program.probes !== null) builder = builder.healthServer(probeServer({ host: program.probes.host, port: program.probes.port, server_retry_after: s(1) }));
    if (program.status !== null && dispatcher !== undefined) {
      const status = (): DispatchStatus => {
        if (watch === null) return dispatcher.status();
        const last = watch.last();
        return { ...dispatcher.status(), doubleStarts: last === null ? null : { count: last.count, dispatchers: last.dispatchers } };
      };
      host = statusHost({ module: dispatcherModule({ status }, { alarms: () => values }, book), host: program.status.host, port: program.status.port });
      builder = host.declare(builder);
    }
  } catch (error) {
    if (error instanceof RangeError) return { ok: false, problems: [error.message] };
    throw error;
  }

  const description = builder.describe();
  const findings = lint(description, HOST_SCENARIO, []);
  ports.log({ event: "declaration", findings: findings.map(({ rule, scope, verdict }) => ({ rule, scope, verdict })) });
  const violated = findings.filter((finding) => finding.verdict === "violated");
  if (violated.length > 0) {
    return { ok: false, problems: violated.map((finding) => `The declaration violates the rule ${finding.rule} at ${finding.scope}.`) };
  }
  return { ok: true, value: { builder, parts, description, findings, group, alarms: () => values, pushes: async () => push?.settled(), doubleStarts: watch, status: host } };
}

/**
 * This function checks each App of a program: its account, its permissions, and that it gets a token. It logs one line for each App.
 *
 * @param program - The program
 * @param secrets - The secrets of the program
 * @param ports - The ports of the program
 * @returns The problems. The list is empty when each App can do the work of the program, and for a program with no App.
 * @throws Error when GitHub gives no answer. The text of the error has no secret.
 */
export async function appProblems(program: Program, secrets: Secrets, ports: ProgramPorts): Promise<readonly string[]> {
  const problems: string[] = [];
  const signal = ports.signal ?? AbortSignal.timeout(GROUP_CHECK_TIMEOUT_MS);
  for (const app of program.github.apps) {
    const { check: checkOf } = openApp(program, app, secrets, ports, (wait, credential) => ports.log({ event: "github-wait", wait, credential }), (text) => ports.secret?.(text));
    const check = await checkOf(neededPermissions(program.github.organization !== null), signal);
    ports.log({ event: "github-app", check });
    problems.push(...check.problems.map((problem) => `The App ${String(app.app)} for ${app.owner}: ${problem}`));
  }
  return problems;
}

/**
 * This function checks that the token of Proxmox VE has each privilege that the program needs. It sends only reads, and it logs the result.
 * A program with the folder provider needs no privilege.
 *
 * @param program - The program
 * @param secrets - The two secrets
 * @param ports - The ports of the program
 * @returns The problems. The list is empty when the token has each privilege of the program.
 * @throws Error when Proxmox VE gives no answer. The text of the error has no secret.
 */
export async function privilegeProblems(program: Program, secrets: Secrets, ports: ProgramPorts): Promise<readonly string[]> {
  const { proxmox } = program;
  if (proxmox === null || secrets.proxmox === null) return [];
  const client = createProxmoxClient({ url: proxmox.url, token: secrets.proxmox, transport: ports.proxmox(proxmox.url) });
  const check = await checkPrivileges(client, proxmox, ports.signal ?? AbortSignal.timeout(GROUP_CHECK_TIMEOUT_MS));
  ports.log({ event: "privileges", check });
  return check.problems;
}

/**
 * This function starts a prepared program. The program operates until its shutdown.
 *
 * @param prepared - The prepared program
 * @param ports - The ports of the program. Give the clock of `prepareProgram` again.
 * @returns The lifecycle of the service. Its promise `done` gives the exit code.
 */
export function runProgram(
  prepared: Prepared,
  ports: Pick<ProgramPorts, "clock" | "process">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Lifecycle> {
  return prepared.builder.run({
    ...(ports.clock === undefined ? {} : { clock: ports.clock }),
    ...(ports.process === undefined ? {} : { process: ports.process }),
    telemetry: { env: telemetryEnvironment(env) },
  });
}

/**
 * This function gives the environment of the telemetry of the service. The default protocol of OTLP is `http/json`,
 * because the sink reads only JSON. A protocol of the environment stays.
 *
 * @param env - The environment of the process
 * @returns The environment with a protocol
 */
export function telemetryEnvironment(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> {
  return env["OTEL_EXPORTER_OTLP_PROTOCOL"]?.trim() ? env : { ...env, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" };
}

/**
 * This function gives the URL of the liveness probe of a program.
 * An address that takes each interface gives the loopback address.
 *
 * @param probes - The address of the server of the probes
 * @returns The URL
 */
export function livenessUrl(probes: ProgramProbes): string {
  const host = probes.host === "0.0.0.0" ? "127.0.0.1" : probes.host === "::" ? "::1" : probes.host;
  return `http://${host.includes(":") ? `[${host}]` : host}:${probes.port}/liveness`;
}
