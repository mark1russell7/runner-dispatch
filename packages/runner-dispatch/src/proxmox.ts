import { checkSettingsDocument } from "./check.ts";
import { isObject, isRepositoryName, show } from "./policy.ts";
import type { MachineMemory, MachineProvider, MachineStatus, ProviderMachine, SpareCount, StopSignal, Traffic } from "./ports.ts";
import { isId, type MachineRecord } from "./records.ts";

/** This type is the method of a request to the API of Proxmox VE. */
export type ProxmoxMethod = "GET" | "POST" | "PUT" | "DELETE";

/** This record is one request to the API of Proxmox VE. */
export interface ProxmoxRequest {
  /** This field is the method of the request. */
  readonly method: ProxmoxMethod;
  /** This field is the path of the request under `/api2/json`, for example `/cluster/nextid`. */
  readonly path: string;
  /**
   * This field has the parameters of the request.
   * The client sends the parameters of a `POST` or a `PUT` in the body. Thus the access log of the host has no value of them.
   */
  readonly parameters: Readonly<Record<string, string | number>>;
}

/** This record is the answer of Proxmox VE to one request. */
export interface ProxmoxAnswer {
  /** This field is the HTTP status of the answer. */
  readonly status: number;
  /** This field is the text of the status. Proxmox VE puts the text of an error there. */
  readonly message: string;
  /** This field is the field `data` of the JSON body. It is `null` when the body has no data. */
  readonly data: unknown;
}

/**
 * This port is a client of the API of Proxmox VE. The client adds the API token to each request.
 * Each status is an answer. The method throws only when it gets no answer, or when the signal stops the request.
 */
export interface ProxmoxApi<Signal extends StopSignal = StopSignal> {
  /** This method sends one request and gives the answer of Proxmox VE. */
  request(request: ProxmoxRequest, signal: Signal): Promise<ProxmoxAnswer>;
}

/** This record tells how the provider makes a machine of one size. */
export interface ProxmoxSize {
  /** This field is the node of the template. Each machine of the size is on this node. */
  readonly node: string;
  /** This field is the VMID of the template. The provider makes a linked clone of it. */
  readonly template: number;
  /**
   * This optional field is the VMID of a second template of the size, on the same node. `refreshTemplate` builds the two in turn.
   * The provider clones the one that has the tag of `CURRENT_TEMPLATE_TAG`. When none or each of the two has it, the provider clones `template`.
   */
  readonly secondTemplate?: number;
  /** This field is the count of the processor cores of the machine. When it is absent, the machine has the cores of the template. */
  readonly cores?: number;
  /** This field is the memory of the machine in MiB. When it is absent, the machine has the memory of the template. */
  readonly memory?: number;
}

/** This record has the paths of the two files that the provider writes in the machine. Each path is on a file system in memory. */
export interface MachineFiles {
  /** This field is the path of the document of the check settings. */
  readonly check: string;
  /** This field is the path of the one-job configuration of the runner. The provider writes it last. */
  readonly configuration: string;
}

/** This record is a range of VMIDs, with its two ends. Only the machines of one dispatcher use the range. */
export interface VmidRange {
  /** This field is the lowest VMID of the range. */
  readonly low: number;
  /** This field is the highest VMID of the range. */
  readonly high: number;
}

/** This record has the options of a Proxmox provider. */
export interface ProxmoxProviderOptions<Signal extends StopSignal = StopSignal> {
  /** This field is the client of the API. */
  readonly api: ProxmoxApi<Signal>;
  /** This field is the pool of the machines. The pool has only the machines of this dispatcher, and not the templates. */
  readonly pool: string;
  /** This field has the template of each size of a machine. */
  readonly sizes: Readonly<Record<string, ProxmoxSize>>;
  /**
   * This field is the range of the VMIDs of the machines. Each new machine gets a VMID of the range, and the provider
   * does not see or touch a VM outside the range. When it is absent, Proxmox VE gives the next free VMID.
   */
  readonly vmids?: VmidRange;
  /** This field has the paths of the files in the machine. The default is `MACHINE_FILES`. */
  readonly files?: MachineFiles;
  /**
   * This field is the first three bytes of the MAC address of each machine, for example `02:72:64`. The last three bytes
   * come from the VMID (`machineMac`). Thus a new machine with the VMID of an old machine has the MAC address of the old
   * machine. A DHCP server then gives it the same lease. Without the prefix, each clone gets a new MAC address. Then each
   * machine takes a new lease until the pool of the DHCP server is empty.
   *
   * - The first byte is a locally administered unicast address: its second bit is 1 and its first bit is 0.
   * - Give each dispatcher on one network its own prefix.
   * - The template must ask DHCP with the MAC address as its client id. The template of this package does.
   *
   * When it is absent, each clone keeps the MAC address that Proxmox VE gives it.
   */
  readonly macPrefix?: string;
  /**
   * This field tells if the provider reads the memory of each operating machine at each list, through the guest agent.
   * The read is `GET agent/file-read` of `/proc/meminfo`. The default is `true`.
   */
  readonly memory?: boolean;
  /** This function gets each problem of one machine that does not stop the list. A text has no credential. */
  readonly problem?: (text: string) => void;
}

/** This constant has the default paths of the files in a machine. The directory `/run` is a file system in memory. */
export const MACHINE_FILES: MachineFiles = Object.freeze({
  check: "/run/runner-dispatch/check.json",
  configuration: "/run/runner-dispatch/configuration",
});

/** This constant is the format id of the record of a machine in the description of its VM. */
export const MACHINE_DESCRIPTION_FORMAT = "runner-machine/1";

/** This constant is the format id of the record of a spare in the description of its VM. */
export const SPARE_DESCRIPTION_FORMAT = "runner-spare/1";

/**
 * This constant is the longest uptime of a spare, in seconds. The provider then destroys it and makes a new one.
 * It is less than the 30 minutes after which the template stops a machine with no configuration.
 */
export const SPARE_SECONDS = 1500;

/** This constant is the most calls of `spares` that the provider waits after a spare that failed. */
const SPARE_REST_MAX = 32;

/** This constant is the tag of the template that the provider clones, when a size has two templates. */
export const CURRENT_TEMPLATE_TAG = "runner-current";

/** This constant is the tag of a VM that has its configuration. */
export const DELIVERED_TAG = "delivered";

/** This constant is the largest content of one file write of the guest agent, in characters. */
export const FILE_WRITE_LIMIT = 61_440;

/** This constant is the path of the file in the machine that has the memory of the guest. */
export const MEMINFO_FILE = "/proc/meminfo";

const MEMINFO_LINE = /^(\w+):\s+(\d{1,15})\s+kB\s*$/;

/** This constant is the count of the tries of the provider to find a free VMID for one machine. */
export const VMID_TRIES = 8;

const NODE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const POOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const MACHINE_NAME = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SIZE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const TASK = /^UPID:[A-Za-z0-9-]+:[^\s/?#%]+:$/;
const TAKEN = /already exists/i;
const GONE = /does not exist/i;
const OWN_DEVICE = /^(?:lo$|docker\d|podman\d|cni\d|virbr\d|br-|veth)/;
const NO_AGENT = /no qemu guest agent configured/i;
const RECORD_KEYS: readonly string[] = ["format", "name", "size", "repository", "runId", "runAttempt"];

/** This function tells if a value is a VMID of Proxmox VE: a whole number from 100 to 999999999. */
export function isVmid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= 999_999_999;
}

const MAC_PREFIX = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){2}$/;
const MAC = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const DEVICE_OPTIONS: ReadonlySet<string> = new Set(["bridge", "firewall", "link_down", "macaddr", "mtu", "queues", "rate", "tag", "trunks"]);

/** This function gives the problem of a prefix of the MAC addresses, or `undefined` when the prefix is valid. */
export function macPrefixProblem(prefix: unknown): string | undefined {
  if (typeof prefix !== "string" || !MAC_PREFIX.test(prefix)) return "The field macPrefix is not three bytes in hexadecimal with colons, for example 02:72:64.";
  const first = Number.parseInt(prefix.slice(0, 2), 16);
  if ((first & 0b11) !== 0b10) return "The first byte of the field macPrefix is not a locally administered unicast address (its two low bits must be 1 and 0).";
  return undefined;
}

/**
 * This function gives the MAC address of the machine with a VMID: the prefix, then the low 24 bits of the VMID, in upper case.
 * Two VMIDs that differ by less than 2^24 give two different addresses.
 *
 * @param prefix - The first three bytes, as `macPrefixProblem` accepts them
 * @param vmid - The VMID of the machine
 * @returns The MAC address, for example `02:72:64:00:23:29` for the VMID 9001
 * @throws RangeError when the prefix or the VMID is not valid
 */
export function machineMac(prefix: string, vmid: number): string {
  const problem = macPrefixProblem(prefix);
  if (problem !== undefined) throw new RangeError(problem);
  if (!isVmid(vmid)) throw new RangeError(`The VMID ${show(vmid)} is not a VMID.`);
  const low = vmid % 0x1000000;
  const tail = [low >> 16, (low >> 8) & 0xff, low & 0xff].map((byte) => byte.toString(16).padStart(2, "0"));
  return [prefix, ...tail].join(":").toUpperCase();
}

/**
 * This function gives a network device of Proxmox VE with another MAC address. It keeps the model and each other option.
 * Proxmox VE writes the device as `virtio=<mac>,bridge=vmbr0`, and it also reads `model=virtio,macaddr=<mac>`.
 *
 * @param device - The value of the option `net0`
 * @param mac - The new MAC address
 * @returns The new value, or `null` when the device has no model
 */
export function withMac(device: string, mac: string): string | null {
  if (!MAC.test(mac)) return null;
  const parts = device.split(",").filter((part) => part.length > 0);
  const [first, ...rest] = parts;
  if (first === undefined) return null;
  const others = rest.filter((part) => !part.startsWith("macaddr="));
  if (first.startsWith("model=")) return [first, `macaddr=${mac}`, ...others].join(",");
  const model = first.split("=")[0] ?? "";
  if (!/^[a-z][a-z0-9_-]*$/.test(model) || DEVICE_OPTIONS.has(model)) return null;
  return [`${model}=${mac}`, ...others].join(",");
}

/**
 * This function gives the memory in use in a guest from the text of its `/proc/meminfo`: `MemTotal` minus `MemAvailable`.
 * The kernel gives each value in KiB. The function gives MiB, rounded up. It does not throw.
 *
 * @param meminfo - The text of the file
 * @returns The memory in use in MiB, or `null` when the text does not have the two values or has more available memory than total memory
 */
export function guestMemoryMb(meminfo: unknown): number | null {
  if (typeof meminfo !== "string") return null;
  const values = new Map<string, number>();
  for (const line of meminfo.split("\n")) {
    const match = MEMINFO_LINE.exec(line);
    if (match !== null) values.set(match[1] ?? "", Number(match[2]));
  }
  const valueOf = (key: string): number | null => values.get(key) ?? null;
  const total = valueOf("MemTotal");
  const available = valueOf("MemAvailable");
  if (total === null || available === null || available > total) return null;
  return Math.ceil((total - available) / 1024);
}

/** This function tells if a value is the id of a task (a UPID) with no character that changes a path. */
const isTask = (value: unknown): value is string => typeof value === "string" && TASK.test(value);

/** This function gives the node of a task. The node is the second field of the UPID. */
const nodeOfTask = (task: string): string => task.split(":")[1] ?? "";

/** This function gives the problems of the record of a machine. */
function recordProblems(machine: MachineRecord): string[] {
  const problems: string[] = [];
  if (typeof machine.name !== "string" || !MACHINE_NAME.test(machine.name)) {
    problems.push(`The name ${show(machine.name)} is not a name of a VM: a small letter, then 62 small letters, digits or hyphens at most.`);
  }
  if (typeof machine.size !== "string" || !SIZE_NAME.test(machine.size)) problems.push(`The size ${show(machine.size)} is not a size name.`);
  if (!isRepositoryName(machine.repository)) problems.push(`The repository ${show(machine.repository)} is not a name as owner/name.`);
  if (!isId(machine.runId)) problems.push("The id of the run is not a whole number from 1.");
  if (!isId(machine.runAttempt)) problems.push("The number of the try is not a whole number from 1.");
  return problems;
}

/**
 * This function gives the description of the VM of a machine: its record as JSON, with no credential.
 * Each account that can read the VM can read the description.
 *
 * @param machine - The record of the machine
 * @returns The JSON text of the record, with the format id
 * @throws RangeError when the record is not valid
 */
export function machineDescription(machine: MachineRecord): string {
  const problems = recordProblems(machine);
  if (problems.length > 0) throw new RangeError(`The record of the machine is not valid. ${problems.join(" ")}`);
  const { name, size, repository, runId, runAttempt } = machine;
  return JSON.stringify({ format: MACHINE_DESCRIPTION_FORMAT, name, size, repository, runId, runAttempt });
}

/**
 * This function reads the record of a machine from the description of its VM. It does not throw.
 *
 * @param description - The description of the VM
 * @returns The record, or `null` when the description is not the record of a machine
 */
export function parseMachineDescription(description: unknown): MachineRecord | null {
  if (typeof description !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(description);
  } catch {
    return null;
  }
  if (!isObject(value) || value["format"] !== MACHINE_DESCRIPTION_FORMAT) return null;
  if (Object.keys(value).some((key) => !RECORD_KEYS.includes(key))) return null;
  const machine = {
    name: value["name"],
    size: value["size"],
    repository: value["repository"],
    runId: value["runId"],
    runAttempt: value["runAttempt"],
  } as MachineRecord;
  return recordProblems(machine).length === 0 ? Object.freeze(machine) : null;
}

/** This function gives the problems of the options of a provider. */
function optionsProblems(options: ProxmoxProviderOptions<StopSignal>): string[] {
  const problems: string[] = [];
  if (!isObject(options.api) || typeof options.api.request !== "function") problems.push("The field api has no method request.");
  if (typeof options.pool !== "string" || !POOL.test(options.pool)) problems.push(`The pool ${show(options.pool)} is not the name of a pool.`);
  const sizes = isObject(options.sizes) ? Object.entries(options.sizes) : [];
  if (sizes.length === 0) problems.push("The field sizes has no size.");
  for (const [name, size] of sizes) {
    const where = `The size ${show(name)}`;
    if (!SIZE_NAME.test(name)) problems.push(`${where} is not a size name.`);
    if (!isObject(size)) {
      problems.push(`${where} is not an object.`);
      continue;
    }
    if (typeof size["node"] !== "string" || !NODE.test(size["node"])) problems.push(`${where} has a node that is not the name of a node.`);
    if (!isVmid(size["template"])) problems.push(`${where} has a template that is not a VMID.`);
    const second = size["secondTemplate"];
    if (second !== undefined && (!isVmid(second) || second === size["template"])) problems.push(`${where} has a second template that is not a VMID, or that is the first template.`);
    const cores = size["cores"];
    if (cores !== undefined && !(Number.isSafeInteger(cores) && (cores as number) >= 1 && (cores as number) <= 1024)) {
      problems.push(`${where} has a count of cores that is not a whole number from 1 to 1024.`);
    }
    const memory = size["memory"];
    if (memory !== undefined && !(Number.isSafeInteger(memory) && (memory as number) >= 16)) {
      problems.push(`${where} has a memory that is not a whole number of MiB from 16.`);
    }
  }
  const range = options.vmids;
  if (range !== undefined) {
    if (!isObject(range) || !isVmid(range.low) || !isVmid(range.high) || range.low > range.high) {
      problems.push("The field vmids does not have two VMIDs low and high, with low not more than high.");
    } else {
      for (const [name, size] of sizes) {
        const templates = isObject(size) ? [size["template"], size["secondTemplate"]] : [];
        if (templates.some((template) => isVmid(template) && template >= range.low && template <= range.high)) {
          problems.push(`The template of the size ${show(name)} is in the range of the field vmids.`);
        }
      }
    }
  }
  if (options.macPrefix !== undefined) {
    const problem = macPrefixProblem(options.macPrefix);
    if (problem !== undefined) problems.push(problem);
  }
  const files = options.files ?? MACHINE_FILES;
  const path = (value: unknown): boolean => typeof value === "string" && /^\/[^\0]+$/.test(value) && !value.endsWith("/");
  if (!isObject(files) || !path(files.check) || !path(files.configuration) || files.check === files.configuration) {
    problems.push("The field files does not have two different absolute paths of files.");
  }
  return problems;
}

/** This record is one VM of the pool, as the list of the cluster shows it. */
interface Row {
  readonly vmid: number;
  readonly node: string;
  readonly name: string;
  readonly status: string;
  readonly lock: string;
  readonly tags: readonly string[];
  readonly uptime: number;
  readonly traffic: Traffic | null;
  readonly hostMb: number | null;
}

/** This function gives the VMID of each template of the list that has the tag of the current template. */
const currentOf = (data: unknown): ReadonlySet<number> =>
  new Set(
    (Array.isArray(data) ? data : []).flatMap((item: unknown) =>
      isObject(item) && item["template"] === 1 && isVmid(item["vmid"]) && tagsOf(item["tags"]).includes(CURRENT_TEMPLATE_TAG) ? [item["vmid"]] : [],
    ),
  );

/** This function tells if a value is a count of bytes. */
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * This function gives the traffic of a VM that operates. Proxmox VE counts it from the start of the VM, and a stopped VM has the count 0.
 * Its field `netin` has the bytes that went to the guest. It gives `null` when a count is not readable.
 */
const trafficOf = (item: Readonly<Record<string, unknown>>): Traffic | null => {
  const { netin: received, netout: sent } = item;
  return item["status"] === "running" && isCount(received) && isCount(sent) ? { received, sent } : null;
};

/**
 * This function gives the memory that a VM uses on its host, in MiB and rounded up, from the field `memhost` of the list.
 * Proxmox VE has this field from version 9. It gives `null` for a VM that does not operate and for a list with no such field.
 */
const hostMemoryOf = (item: Readonly<Record<string, unknown>>): number | null => {
  const { memhost: bytes } = item;
  return item["status"] === "running" && isCount(bytes) && bytes > 0 ? Math.ceil(bytes / 2 ** 20) : null;
};

/** This function gives the text of a value, or the empty text. */
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** This function gives the tags of a VM. Proxmox VE accepts semicolons, commas and spaces between two tags. */
const tagsOf = (value: unknown): readonly string[] => text(value).split(/[;,\s]+/).filter((tag) => tag.length > 0);

/**
 * This function reads the VMs of a pool from the list of the resources of the cluster. A template is not a VM of the pool.
 * With a range, a VM outside the range is not a VM of the pool.
 * It gives `null` when a VM of the pool has no readable VMID or node.
 */
function rowsOf(data: unknown, pool: string, range: VmidRange | undefined): Row[] | null {
  if (!Array.isArray(data)) return null;
  const rows: Row[] = [];
  for (const item of data) {
    if (!isObject(item) || item["type"] !== "qemu" || item["pool"] !== pool || item["template"] === 1) continue;
    const vmid = item["vmid"];
    const node = item["node"];
    if (!isVmid(vmid) || typeof node !== "string" || !NODE.test(node)) return null;
    if (range !== undefined && (vmid < range.low || vmid > range.high)) continue;
    const uptime = item["uptime"];
    rows.push({
      vmid,
      node,
      name: text(item["name"]),
      status: text(item["status"]),
      lock: text(item["lock"]),
      tags: tagsOf(item["tags"]),
      uptime: typeof uptime === "number" ? uptime : 0,
      traffic: trafficOf(item),
      hostMb: hostMemoryOf(item),
    });
  }
  return rows;
}

/**
 * This function tells if the answer of the guest agent has an IPv4 address that a DHCP server or an operator gave.
 * A loopback address and a link-local address (169.254.0.0/16) are not such addresses.
 * The address of a bridge of containers is also not such an address: the machine gives it to itself.
 * It gives `null` when the answer is not readable.
 */
function hasAddress(data: unknown): boolean | null {
  const result = isObject(data) ? data["result"] : undefined;
  if (!Array.isArray(result)) return null;
  return result.some((device) => {
    if (!isObject(device) || OWN_DEVICE.test(text(device["name"]))) return false;
    const addresses = device["ip-addresses"];
    if (!Array.isArray(addresses)) return false;
    return addresses.some((each) => {
      const address = isObject(each) && each["ip-address-type"] === "ipv4" ? text(each["ip-address"]) : "";
      return address !== "" && !address.startsWith("127.") && !address.startsWith("169.254.");
    });
  });
}

/** This type is the state of a task of Proxmox VE. */
type TaskState =
  | { readonly kind: "running" }
  | { readonly kind: "ok" }
  | { readonly kind: "failed"; readonly text: string }
  | { readonly kind: "unknown"; readonly text: string };

/** This type is the step of a machine that the provider makes. */
type Stage =
  | { readonly kind: "cloning"; readonly task: string }
  | { readonly kind: "starting"; readonly task: string }
  | { readonly kind: "booting" }
  | { readonly kind: "tagging" }
  | { readonly kind: "failed" };

/** This record is a machine that the provider makes. The process memory is the only place of its configuration. */
interface Making {
  readonly machine: MachineRecord;
  readonly size: ProxmoxSize;
  readonly vmid: number;
  readonly check: string;
  configuration: string | null;
  stage: Stage;
  noted: boolean;
}

/** This record is a VM that the provider destroys, with the task that it waits for. */
interface Leaving {
  readonly vmid: number;
  task: string | null;
}

/** This record is a machine that the provider destroys. */
interface Ending extends Leaving {
  readonly machine: MachineRecord;
}

/** This record is a spare. Its uptime is that of the last list, or -1 before its start. */
interface Spare extends Leaving {
  readonly name: string;
  readonly size: string;
  readonly template: number;
  stage: "cloning" | "starting" | "running" | "ending";
  uptime: number;
}

/**
 * This function makes a provider of the machines on Proxmox VE. Each machine is a linked clone of the template of its size, in one pool.
 *
 * - The description of each VM has the record of its machine. The provider finds its machines from the pool and these records.
 * - The method `machines` also moves each machine to its next step: the size, the start, and the files through the guest agent.
 * - The configuration goes only in the body of one file write, and the provider keeps it only in the process memory.
 * - A VM with no tag `delivered` and with no configuration in the memory cannot operate. The provider shows it as stopped.
 * - The provider stops and deletes only a VM of the pool with the record of the machine.
 * - With the option `vmids`, each machine gets a VMID of the range, and the provider does not see a VM outside the range.
 * - With the option `macPrefix`, each machine gets the MAC address of its VMID before its start.
 * - The method `spares` keeps booted machines with no job. The method `make` gives such a machine its name and its record, thus the job does not wait for a boot.
 * - The method `machines` also reads the addresses of each operating machine that this provider made, until it has an IPv4 address.
 *   A read that fails does not stop the list.
 * - The method `machines` gives the network traffic and the memory on the host of each operating machine. They are in the list of the VMs, thus they need no request.
 *
 * @param options - The client of the API, the pool, the sizes, the range of the VMIDs, the paths of the files and the receiver of the problems
 * @returns The provider
 * @throws RangeError when the options are not valid
 */
export function createProxmoxProvider<Signal extends StopSignal = StopSignal>(options: ProxmoxProviderOptions<Signal>): MachineProvider<Signal> {
  const problems = optionsProblems(options as ProxmoxProviderOptions<StopSignal>);
  if (problems.length > 0) throw new RangeError(`The options of the Proxmox provider are not valid. ${problems.join(" ")}`);
  const { api, pool } = options;
  const files = options.files ?? MACHINE_FILES;
  const sizes = new Map(Object.entries(options.sizes));
  const making = new Map<string, Making>();
  const ending = new Map<string, Ending>();
  const picking = new Set<number>();
  const records = new Map<number, { readonly name: string; readonly machine: MachineRecord | null }>();
  /** This set has the name of each machine that its last read of the memory failed. The provider tells only the first failure of a sequence. */
  const unread = new Set<string>();
  /** This map has the time to the first address of each machine that this provider made. A machine with no read has the value `undefined`. */
  const addresses = new Map<string, number | null | undefined>();
  /** This map has the spares by their VMID. No VM is a spare and a machine at one time. */
  const spares = new Map<number, Spare>();
  /** This map has the uptime of each spare at the time that a machine took it, by the name of the machine. */
  const taken = new Map<string, number>();
  /** This map has the count of the failures in a row of the spares of a size, and the count of the calls to wait. */
  const rests = new Map<string, { readonly failures: number; left: number }>();

  /** This set has the templates with the tag of the current template, as the last list shows them. */
  let current: ReadonlySet<number> = new Set();

  /** This function gives the template that a new clone of a size uses. */
  const templateOf = ({ template, secondTemplate }: ProxmoxSize): number =>
    secondTemplate !== undefined && current.has(secondTemplate) && !current.has(template) ? secondTemplate : template;

  const tell = (problem: string): void => {
    try {
      options.problem?.(problem);
    } catch {
      // A receiver that throws does not stop the provider.
    }
  };
  const call = (method: ProxmoxMethod, path: string, parameters: Readonly<Record<string, string | number>>, signal: Signal) =>
    api.request({ method, path, parameters }, signal);
  const vmPath = (node: string, vmid: number): string => `/nodes/${node}/qemu/${vmid}`;
  const said = (answer: ProxmoxAnswer): string => `the status ${answer.status}, ${show(answer.message)}`;

  /** This function gives the description of a spare. It has each fact of the clone, thus a spare of a changed size does not fit. */
  const spareDescription = (name: string, size: ProxmoxSize): string =>
    JSON.stringify({
      format: SPARE_DESCRIPTION_FORMAT,
      size: name,
      template: templateOf(size),
      cores: size.cores ?? null,
      memory: size.memory ?? null,
      macPrefix: options.macPrefix ?? null,
    });

  /** This function adds a spare that a process before this one made. A spare that does not fit a size leaves. */
  const adoptSpare = (row: Row, description: string): boolean => {
    let value: unknown;
    try {
      value = JSON.parse(description);
    } catch {
      return false;
    }
    if (!isObject(value) || value["format"] !== SPARE_DESCRIPTION_FORMAT) return false;
    const name = text(value["size"]);
    const size = sizes.get(name);
    const fits = size !== undefined && size.node === row.node && description.trim() === spareDescription(name, size);
    const template = size === undefined ? 0 : templateOf(size);
    spares.set(row.vmid, { vmid: row.vmid, name: row.name, size: name, template, task: null, stage: fits && row.status === "running" ? "running" : "ending", uptime: row.uptime });
    return true;
  };

  const list = async (signal: Signal): Promise<Row[]> => {
    const answer = await call("GET", "/cluster/resources", { type: "vm" }, signal);
    if (answer.status !== 200) throw new Error(`Proxmox VE did not list the VMs: ${said(answer)}.`);
    current = currentOf(answer.data);
    const rows = rowsOf(answer.data, pool, options.vmids);
    if (rows === null) throw new Error("Proxmox VE gave a list of the VMs that is not readable.");
    return rows;
  };

  /** This function gives the record of the machine of a VM. It gives `null` for a VM that is not a machine of this provider. */
  const recordOf = async (row: Row, signal: Signal): Promise<MachineRecord | null> => {
    const known = records.get(row.vmid);
    if (known !== undefined && known.name === row.name) return known.machine;
    // A VM that the provider deletes has no description. The provider read the record of each of its machines before.
    if (row.lock === "destroyed") return null;
    const answer = await call("GET", `${vmPath(row.node, row.vmid)}/config`, {}, signal);
    if (answer.status !== 200 || !isObject(answer.data)) {
      if (GONE.test(answer.message)) return null;
      throw new Error(`Proxmox VE did not give the configuration of the VM ${row.vmid}: ${said(answer)}.`);
    }
    if (adoptSpare(row, text(answer.data["description"]))) return null;
    const parsed = parseMachineDescription(answer.data["description"]);
    // The list of the cluster can show the old name of a spare for some seconds after a machine took it. The configuration has the new name.
    const machine = parsed !== null && (parsed.name === row.name || parsed.name === answer.data["name"]) ? parsed : null;
    if (machine === null) tell(`The VM ${row.vmid} of the pool ${show(pool)} has no record of a machine with its name. The provider does not touch it.`);
    records.set(row.vmid, { name: row.name, machine });
    return machine;
  };

  const taskOf = async (task: string, signal: Signal): Promise<TaskState> => {
    const answer = await call("GET", `/nodes/${nodeOfTask(task)}/tasks/${task}/status`, {}, signal);
    if (answer.status !== 200 || !isObject(answer.data)) return { kind: "unknown", text: said(answer) };
    if (answer.data["status"] === "running") return { kind: "running" };
    if (answer.data["status"] !== "stopped") return { kind: "unknown", text: `the task status ${show(answer.data["status"])}` };
    const exit = text(answer.data["exitstatus"]);
    return exit === "OK" || /^WARNINGS: \d+$/.test(exit) ? { kind: "ok" } : { kind: "failed", text: exit };
  };

  /** This function stops the work on a machine that cannot operate. The configuration leaves the memory. */
  const fail = (entry: Making, problem: string): MachineStatus => {
    entry.stage = { kind: "failed" };
    entry.configuration = null;
    tell(problem);
    return "stopped";
  };

  const write = async (entry: Making, row: Row, file: string, content: string, secret: boolean, signal: Signal): Promise<boolean> => {
    const answer = await call("POST", `${vmPath(row.node, row.vmid)}/agent/file-write`, { file, content }, signal);
    if (answer.status === 200) return true;
    // The text of the answer to the write of a credential can have a part of the credential. Thus the problem has only the status.
    const reason = secret ? `the status ${answer.status}` : said(answer);
    tell(`Proxmox VE did not write the file ${show(file)} in the machine ${show(entry.machine.name)}: ${reason}.`);
    return false;
  };

  /** This function sets the size and the network device of a new clone, and it starts the clone. It gives the task of the start, or the problem. */
  const startClone = async (label: string, size: ProxmoxSize, row: Row, signal: Signal): Promise<{ readonly task: string } | { readonly problem: string }> => {
    const name = show(label);
    const change: Record<string, string | number> = {};
    if (size.cores !== undefined) change["cores"] = size.cores;
    if (size.memory !== undefined) change["memory"] = size.memory;
    if (options.macPrefix !== undefined) {
      // The same VMID gives the same MAC address, so the DHCP server gives the lease of the old machine again.
      const config = await call("GET", `${vmPath(row.node, row.vmid)}/config`, {}, signal);
      const device = config.status === 200 && isObject(config.data) ? config.data["net0"] : undefined;
      const net0 = typeof device === "string" ? withMac(device, machineMac(options.macPrefix, row.vmid)) : null;
      if (net0 === null) return { problem: `Proxmox VE gave no network device net0 of the machine ${name} that the provider can change: ${said(config)}.` };
      change["net0"] = net0;
    }
    // A clone gets the tags of its template. A tag `delivered` of the template does not tell that this machine has its configuration.
    if (row.tags.includes(DELIVERED_TAG)) {
      const kept = row.tags.filter((tag) => tag !== DELIVERED_TAG);
      if (kept.length > 0) change["tags"] = kept.join(";");
      else change["delete"] = "tags";
    }
    if (Object.keys(change).length > 0) {
      const answer = await call("PUT", `${vmPath(row.node, row.vmid)}/config`, change, signal);
      if (answer.status !== 200) return { problem: `Proxmox VE did not set the size or the network device of the machine ${name}: ${said(answer)}.` };
    }
    const start = await call("POST", `${vmPath(row.node, row.vmid)}/status/start`, {}, signal);
    if (start.status !== 200 || !isTask(start.data)) return { problem: `Proxmox VE did not start the machine ${name}: ${said(start)}.` };
    return { task: start.data };
  };

  /** This function moves a machine that the provider makes to its next step, and gives its status. */
  const advanceMaking = async (entry: Making, row: Row | null, signal: Signal): Promise<MachineStatus> => {
    const name = show(entry.machine.name);
    const stage = entry.stage;
    switch (stage.kind) {
      case "failed":
        return "stopped";
      case "cloning": {
        const task = await taskOf(stage.task, signal);
        if (task.kind === "failed") return fail(entry, `The clone of the machine ${name} failed: ${show(task.text)}.`);
        if (task.kind === "unknown") tell(`Proxmox VE did not give the state of the clone of the machine ${name}: ${task.text}.`);
        // The VM joins the pool at the end of the clone. Until the list shows it, the machine waits.
        if (task.kind !== "ok" || row === null) return "making";
        const start = await startClone(entry.machine.name, entry.size, row, signal);
        if ("problem" in start) return fail(entry, start.problem);
        entry.stage = { kind: "starting", task: start.task };
        return "making";
      }
      case "starting": {
        const task = await taskOf(stage.task, signal);
        if (task.kind === "failed") return fail(entry, `The start of the machine ${name} failed: ${show(task.text)}.`);
        if (task.kind === "unknown") tell(`Proxmox VE did not give the state of the start of the machine ${name}: ${task.text}.`);
        // The row of this list can be older than the end of the start. Thus the next list reads the machine.
        if (task.kind === "ok") entry.stage = { kind: "booting" };
        return "making";
      }
      case "booting": {
        // The VM was in the pool before its start. When the list does not show it, an operator removed it.
        if (row === null) return fail(entry, `The machine ${name} is not in the pool.`);
        if (row.status !== "running") return fail(entry, `The machine ${name} stopped before it got its configuration.`);
        const ping = await call("POST", `${vmPath(row.node, row.vmid)}/agent/ping`, {}, signal);
        if (ping.status !== 200) {
          if (NO_AGENT.test(ping.message) && !entry.noted) {
            entry.noted = true;
            tell(`The machine ${name} has no guest agent. The template of the size ${show(entry.machine.size)} needs the option agent 1.`);
          }
          return "making";
        }
        const configuration = entry.configuration;
        if (configuration === null) return "stopped";
        if (!(await write(entry, row, files.check, entry.check, false, signal))) return "making";
        if (!(await write(entry, row, files.configuration, configuration, true, signal))) return "making";
        entry.configuration = null;
        entry.stage = { kind: "tagging" };
        return advanceMaking(entry, row, signal);
      }
      case "tagging": {
        if (row === null) return "operating";
        const tags = [...row.tags.filter((tag) => tag !== DELIVERED_TAG), DELIVERED_TAG].join(";");
        const answer = await call("PUT", `${vmPath(row.node, row.vmid)}/config`, { tags }, signal);
        // The machine has its configuration. When the tag fails, the provider tries it again at the next list.
        if (answer.status !== 200) tell(`Proxmox VE did not tag the machine ${name}: ${said(answer)}.`);
        else making.delete(entry.machine.name);
        return "operating";
      }
    }
  };

  /** This function moves a VM that the provider destroys to its next step. It gives `true` when the VM is not there. */
  const leave = async (entry: Leaving, label: string, row: Row | null, signal: Signal): Promise<boolean> => {
    const name = show(label);
    if (entry.task !== null) {
      const task = await taskOf(entry.task, signal);
      if (task.kind === "running") return false;
      if (task.kind === "unknown") {
        tell(`Proxmox VE did not give the state of a task of the machine ${name}: ${task.text}.`);
        return false;
      }
      if (task.kind === "failed") tell(`A task of the machine ${name} failed: ${show(task.text)}.`);
      entry.task = null;
      // The row of this list can be older than the end of the task. Thus the next list reads the machine.
      return false;
    }
    if (row === null) return true;
    if (row.lock === "destroyed") return false;
    if (row.status === "running") {
      const answer = await call("POST", `${vmPath(row.node, row.vmid)}/status/stop`, {}, signal);
      if (answer.status === 200 && isTask(answer.data)) entry.task = answer.data;
      else tell(`Proxmox VE did not stop the machine ${name}: ${said(answer)}.`);
      return false;
    }
    // Another task holds the VM, for example a backup. The provider tries again at the next list.
    if (row.lock !== "") return false;
    const answer = await call("DELETE", vmPath(row.node, row.vmid), { purge: 1, "destroy-unreferenced-disks": 1 }, signal);
    if (answer.status === 200 && isTask(answer.data)) {
      entry.task = answer.data;
      return false;
    }
    if (GONE.test(answer.message)) return true;
    tell(`Proxmox VE did not delete the machine ${name}: ${said(answer)}.`);
    return false;
  };

  /** This function moves a machine that the provider destroys to its next step. It gives `null` when the machine is not there. */
  const advanceEnding = async (entry: Ending, row: Row | null, signal: Signal): Promise<MachineStatus | null> => {
    if (!(await leave(entry, entry.machine.name, row, signal))) return "stopped";
    ending.delete(entry.machine.name);
    records.delete(entry.vmid);
    return null;
  };

  /** This function ends the work on a spare that failed. The provider then waits for some calls before it makes a new spare of the size. */
  const failSpare = (spare: { readonly size: string }, problem: string): void => {
    const failures = (rests.get(spare.size)?.failures ?? 0) + 1;
    rests.set(spare.size, { failures, left: Math.min(2 ** failures, SPARE_REST_MAX) });
    tell(problem);
  };

  /** This function moves a spare to its next step. */
  const advanceSpare = async (spare: Spare, row: Row | null, signal: Signal): Promise<void> => {
    const what = `the spare machine ${show(spare.name)}`;
    if ((spare.stage === "cloning" || spare.stage === "starting") && spare.task !== null) {
      const step = spare.stage === "cloning" ? "clone" : "start";
      const task = await taskOf(spare.task, signal);
      if (task.kind === "unknown") tell(`Proxmox VE did not give the state of the ${step} of ${what}: ${task.text}.`);
      if (task.kind === "failed") {
        spare.stage = "ending";
        spare.task = null;
        failSpare(spare, `The ${step} of ${what} failed: ${show(task.text)}.`);
      }
      if (task.kind !== "ok") return;
      if (spare.stage === "starting") {
        spare.stage = "running";
        spare.task = null;
        spare.uptime = 0;
        rests.delete(spare.size);
        return;
      }
      const size = sizes.get(spare.size);
      if (row === null || size === undefined) return;
      const start = await startClone(spare.name, size, row, signal);
      if ("problem" in start) {
        spare.stage = "ending";
        spare.task = null;
        failSpare(spare, start.problem);
      } else {
        spare.stage = "starting";
        spare.task = start.task;
      }
      return;
    }
    // A spare stops itself some minutes after this time. A machine must not take a spare that stops.
    // A spare of a template that is not the current one leaves also. Thus the old template has no clones after some time.
    const size = sizes.get(spare.size);
    if (spare.stage === "running" && row !== null && row.status === "running" && row.uptime < SPARE_SECONDS && size !== undefined && spare.template === templateOf(size)) {
      spare.uptime = row.uptime;
      return;
    }
    spare.stage = "ending";
    if (await leave(spare, spare.name, row, signal)) spares.delete(spare.vmid);
  };

  /** This function gives a machine the oldest spare of its size. It gives `null` when there is no such spare, or when Proxmox VE does not change the spare. */
  const takeSpare = async (machine: MachineRecord, description: string, node: string, signal: Signal): Promise<Spare | null> => {
    const [spare] = [...spares.values()].filter((each) => each.stage === "running" && each.size === machine.size).sort((a, b) => b.uptime - a.uptime);
    if (spare === undefined) return null;
    // No other request can take the spare from here. A spare with an unknown name after a failure leaves, because its VMID stays in the map.
    spare.stage = "ending";
    let reason: string;
    try {
      const answer = await call("PUT", `${vmPath(node, spare.vmid)}/config`, { name: machine.name, description }, signal);
      if (answer.status === 200) {
        spares.delete(spare.vmid);
        return spare;
      }
      reason = said(answer);
    } catch (error) {
      reason = error instanceof Error ? show(error.message) : "no answer";
    }
    tell(`Proxmox VE did not give the spare machine ${show(spare.name)} to the machine ${show(machine.name)}: ${reason}.`);
    return null;
  };

  /** This function starts the clone of one spare. */
  const cloneSpare = async (name: string, size: ProxmoxSize, signal: Signal): Promise<void> => {
    try {
      const template = templateOf(size);
      const vmid = await freeVmid(signal);
      const label = `spare-${vmid}`;
      let answer: ProxmoxAnswer;
      try {
        answer = await call("POST", `${vmPath(size.node, template)}/clone`, { newid: vmid, name: label, pool, description: spareDescription(name, size) }, signal);
      } finally {
        picking.delete(vmid);
      }
      if (answer.status === 200 && isTask(answer.data)) spares.set(vmid, { vmid, name: label, size: name, template, stage: "cloning", task: answer.data, uptime: -1 });
      else failSpare({ size: name }, `Proxmox VE did not clone the template ${template} for a spare machine: ${said(answer)}.`);
    } catch (error) {
      failSpare({ size: name }, `The provider made no spare machine of the size ${show(name)}: ${error instanceof Error ? show(error.message) : "no answer"}.`);
    }
  };

  /** This function moves a machine to its next step, and gives its status. It gives `null` when the machine is not there. */
  const advance = async (machine: MachineRecord, row: Row | null, signal: Signal): Promise<MachineStatus | null> => {
    const end = ending.get(machine.name);
    if (end !== undefined) return advanceEnding(end, row, signal);
    const entry = making.get(machine.name);
    if (entry !== undefined) return advanceMaking(entry, row, signal);
    if (row === null) return null;
    return row.status === "running" && row.tags.includes(DELIVERED_TAG) ? "operating" : "stopped";
  };

  /**
   * This function reads the addresses of an operating machine, until the machine has an IPv4 address.
   * The uptime of the machine at that read is the time to the first address. A read that fails changes nothing.
   */
  const readAddress = async (name: string, row: Row, signal: Signal): Promise<void> => {
    if (!addresses.has(name) || typeof addresses.get(name) === "number") return;
    try {
      const answer = await call("GET", `${vmPath(row.node, row.vmid)}/agent/network-get-interfaces`, {}, signal);
      const found = answer.status === 200 ? hasAddress(answer.data) : null;
      if (found === false) addresses.set(name, null);
      if (found !== true) return;
      const current = await call("GET", `${vmPath(row.node, row.vmid)}/status/current`, {}, signal);
      const uptime = current.status === 200 && isObject(current.data) ? current.data["uptime"] : undefined;
      // A spare started before its machine. Its time counts from the time that the machine took it.
      if (typeof uptime === "number" && Number.isFinite(uptime) && uptime >= 0) addresses.set(name, Math.max(0, uptime - (taken.get(name) ?? 0)));
      // The machine has an address, thus the records do not tell that it has none.
      else addresses.set(name, undefined);
    } catch {
      // The address is only a measure. The next list reads it again.
    }
  };

  /**
   * This function reads the memory of an operating machine through the guest agent. It does not throw.
   * A failed read gives `null` and a problem. The next read tries again, and only the first failure of a sequence is a problem.
   */
  const readMemory = async (machine: MachineRecord, row: Row, signal: Signal): Promise<MachineMemory | null> => {
    const name = machine.name;
    let reason: string;
    try {
      const answer = await call("GET", `${vmPath(row.node, row.vmid)}/agent/file-read`, { file: MEMINFO_FILE }, signal);
      const content = answer.status === 200 && isObject(answer.data) ? answer.data["content"] : undefined;
      const guestMb = guestMemoryMb(content);
      if (guestMb !== null) {
        unread.delete(name);
        return { guestMb };
      }
      reason = answer.status === 200 ? "the file has no MemTotal and MemAvailable" : said(answer);
    } catch (error) {
      if (signal.aborted) return null;
      reason = error instanceof Error ? error.message : String(error);
    }
    if (!unread.has(name)) tell(`Proxmox VE did not give the memory of the machine ${show(name)}: ${reason}.`);
    unread.add(name);
    return null;
  };

  /** This function tells if a VMID is taken by a machine of this provider that the list does not show yet. */
  const claimed = (vmid: number): boolean =>
    picking.has(vmid) || spares.has(vmid) || [...making.values()].some((each) => each.vmid === vmid) || [...ending.values()].some((each) => each.vmid === vmid);

  /** This function finds a VMID of the range that is free in Proxmox VE and not taken by a clone of this provider. */
  const freeInRange = async (range: VmidRange, signal: Signal): Promise<number> => {
    for (let candidate = range.low; candidate <= range.high; candidate += 1) {
      if (claimed(candidate)) continue;
      const answer = await call("GET", "/cluster/nextid", { vmid: candidate }, signal);
      const vmid = typeof answer.data === "string" || typeof answer.data === "number" ? Number(answer.data) : Number.NaN;
      if (answer.status === 200 && vmid === candidate && !claimed(candidate)) {
        picking.add(candidate);
        return candidate;
      }
    }
    throw new Error(`The provider found no free VMID from ${range.low} to ${range.high}.`);
  };

  /** This function finds a VMID that is free in Proxmox VE and not taken by a clone of this provider. */
  const freeVmid = async (signal: Signal): Promise<number> => {
    if (options.vmids !== undefined) return freeInRange(options.vmids, signal);
    let candidate: number | null = null;
    for (let step = 0; step < VMID_TRIES; step += 1) {
      const answer = await call("GET", "/cluster/nextid", candidate === null ? {} : { vmid: candidate }, signal);
      const vmid = typeof answer.data === "string" || typeof answer.data === "number" ? Number(answer.data) : Number.NaN;
      const free = answer.status === 200 && isVmid(vmid) && (candidate === null || vmid === candidate);
      if (free && !claimed(vmid)) {
        picking.add(vmid);
        return vmid;
      }
      if (candidate === null && !free) throw new Error(`Proxmox VE gave no free VMID: ${said(answer)}.`);
      candidate = (candidate ?? vmid) + 1;
    }
    throw new Error(`The provider found no free VMID in ${VMID_TRIES} tries.`);
  };

  return {
    async make(request, signal) {
      const { machine, configuration } = request;
      const description = machineDescription(machine);
      const size = sizes.get(machine.size);
      if (size === undefined) throw new RangeError(`The size ${show(machine.size)} has no template.`);
      if (making.has(machine.name) || ending.has(machine.name)) throw new RangeError(`The provider has a machine with the name ${show(machine.name)}.`);
      if (typeof configuration !== "string" || configuration.length === 0 || configuration.length > FILE_WRITE_LIMIT) {
        throw new RangeError(`The configuration of the runner is empty, or it is longer than ${FILE_WRITE_LIMIT} characters.`);
      }
      const check = JSON.stringify(checkSettingsDocument(request.check));
      if (check.length > FILE_WRITE_LIMIT) throw new RangeError(`The document of the check is longer than ${FILE_WRITE_LIMIT} characters.`);
      const spare = await takeSpare(machine, description, size.node, signal);
      if (spare !== null) {
        making.set(machine.name, { machine, size, vmid: spare.vmid, check, configuration, stage: { kind: "booting" }, noted: false });
        // The list can show the name of the spare for some seconds. The record then gives the machine for this name also.
        records.set(spare.vmid, { name: spare.name, machine });
        addresses.set(machine.name, undefined);
        taken.set(machine.name, spare.uptime);
        return;
      }
      const template = templateOf(size);
      for (let attempt = 1; ; attempt += 1) {
        const vmid = await freeVmid(signal);
        let answer: ProxmoxAnswer;
        try {
          answer = await call("POST", `${vmPath(size.node, template)}/clone`, { newid: vmid, name: machine.name, pool, description }, signal);
        } finally {
          picking.delete(vmid);
        }
        if (answer.status === 200 && isTask(answer.data)) {
          making.set(machine.name, { machine, size, vmid, check, configuration, stage: { kind: "cloning", task: answer.data }, noted: false });
          addresses.set(machine.name, undefined);
          return;
        }
        // Two clones can get the same free VMID. The clone that comes second fails, and it tries a new VMID.
        if (!TAKEN.test(answer.message) || attempt >= VMID_TRIES) {
          throw new Error(`Proxmox VE did not clone the template ${template} for the machine ${show(machine.name)}: ${said(answer)}.`);
        }
      }
    },

    async machines(signal) {
      const rows = await list(signal);
      const found = await Promise.all(rows.filter((row) => !spares.has(row.vmid)).map(async (row) => ({ row, machine: await recordOf(row, signal) })));
      const byName = new Map<string, { readonly row: Row; readonly machine: MachineRecord }>();
      for (const each of found) {
        if (each.machine === null) continue;
        const name = each.machine.name;
        const other = byName.get(name);
        if (other === undefined) {
          byName.set(name, { row: each.row, machine: each.machine });
          continue;
        }
        // A clone of a machine copies its description. The provider uses only the VM that it made.
        tell(`The VMs ${other.row.vmid} and ${each.row.vmid} have the record of the machine ${show(name)}.`);
        const vmid = (making.get(name) ?? ending.get(name))?.vmid;
        if (each.row.vmid === vmid) byName.set(name, { row: each.row, machine: each.machine });
      }
      const listed = [...byName.values()];
      const seen = new Set(byName.keys());
      const unseen: MachineRecord[] = [];
      for (const each of [...making.values(), ...ending.values()]) {
        if (!seen.has(each.machine.name) && !unseen.some((other) => other.name === each.machine.name)) unseen.push(each.machine);
      }
      const steps: { readonly row: Row | null; readonly machine: MachineRecord }[] = [...listed, ...unseen.map((machine) => ({ row: null, machine }))];
      const statuses = await Promise.all(
        steps.map(async (each) => {
          const status = await advance(each.machine, each.row, signal);
          if (status === "operating" && each.row !== null) await readAddress(each.machine.name, each.row, signal);
          return status;
        }),
      );
      await Promise.all(
        [...spares.values()].map(async (spare) => {
          try {
            await advanceSpare(spare, rows.find((row) => row.vmid === spare.vmid) ?? null, signal);
          } catch (error) {
            // A spare is only a gain of time. Its problem does not stop the list, and the next list tries again.
            tell(`The provider did not move the spare machine ${show(spare.name)}: ${error instanceof Error ? show(error.message) : "no answer"}.`);
          }
        }),
      );
      const vmids = new Set(rows.map((row) => row.vmid));
      for (const vmid of records.keys()) if (!vmids.has(vmid)) records.delete(vmid);
      // The provider reads the memory of each operating machine. A machine that it makes or destroys has no job.
      const memories = await Promise.all(
        steps.map(({ machine, row }, index) =>
          options.memory !== false && statuses[index] === "operating" && row !== null && row.status === "running" ? readMemory(machine, row, signal) : null,
        ),
      );
      for (const name of unread) if (!byName.has(name)) unread.delete(name);
      const shown: ProviderMachine[] = [];
      steps.forEach((each, index) => {
        const status = statuses[index];
        if (status === null || status === undefined) return;
        const memory = memories[index];
        const address = addresses.get(each.machine.name);
        const traffic = each.row?.traffic ?? null;
        // A machine that is not in operation has no job. Its memory is not that of a job.
        const hostMb = status === "operating" ? (each.row?.hostMb ?? null) : null;
        shown.push({ machine: each.machine, status, ...(address === undefined ? {} : { address }), ...(traffic === null ? {} : { traffic }), ...(memory === null || memory === undefined ? {} : { memory }), ...(hostMb === null ? {} : { hostMb }), ...(taken.has(each.machine.name) ? { spare: true as const } : {}) });
      });
      for (const name of taken.keys()) if (!shown.some((each) => each.machine.name === name) && !making.has(name)) taken.delete(name);
      for (const name of addresses.keys()) if (!shown.some((each) => each.machine.name === name) && !making.has(name)) addresses.delete(name);
      return shown;
    },

    async destroy(name, signal) {
      const entry = making.get(name);
      if (entry !== undefined) {
        making.delete(name);
        const stage = entry.stage;
        const task = stage.kind === "cloning" || stage.kind === "starting" ? stage.task : null;
        ending.set(name, { machine: entry.machine, vmid: entry.vmid, task });
      }
      const rows = await list(signal);
      let row: Row | null = null;
      let machine: MachineRecord | null = null;
      for (const each of rows) {
        if (spares.has(each.vmid) || (each.name !== name && records.get(each.vmid)?.machine?.name !== name)) continue;
        const record = await recordOf(each, signal);
        if (record !== null) {
          row = each;
          machine = record;
          break;
        }
      }
      let end = ending.get(name);
      if (end === undefined) {
        if (row === null || machine === null) return;
        end = { machine, vmid: row.vmid, task: null };
        ending.set(name, end);
      }
      await advanceEnding(end, row, signal);
    },

    async spares(counts, signal): Promise<SpareCount> {
      const wanted = (name: string): number => counts[name] ?? 0;
      for (const [name, size] of sizes) {
        const own = [...spares.values()].filter((each) => each.size === name && each.stage !== "ending").sort((a, b) => b.uptime - a.uptime);
        for (const spare of own.slice(wanted(name))) {
          const runs = spare.stage === "running";
          spare.stage = "ending";
          // The memory of the spare is for a machine now, thus the stop does not wait for the next list.
          if (runs) await leave(spare, spare.name, { vmid: spare.vmid, node: size.node, name: spare.name, status: "running", lock: "", tags: [], uptime: 0, traffic: null, hostMb: null }, signal);
        }
      }
      // A spare that leaves still has its memory. Thus a new spare waits for its end.
      let room = [...sizes.keys()].reduce((sum, name) => sum + wanted(name), 0) - spares.size;
      for (const [name, size] of sizes) {
        const missing = Math.min(room, wanted(name) - [...spares.values()].filter((each) => each.size === name).length);
        if (missing <= 0) continue;
        const rest = rests.get(name);
        if (rest !== undefined && rest.left > 0) {
          rest.left -= 1;
          continue;
        }
        for (let step = 0; step < missing; step += 1) await cloneSpare(name, size, signal);
        room -= missing;
      }
      return { ready: [...spares.values()].filter((each) => each.stage === "running").length, total: spares.size };
    },
  };
}
