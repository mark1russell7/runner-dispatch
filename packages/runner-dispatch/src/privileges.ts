import { isObject, show } from "./policy.ts";
import type { StopSignal } from "./ports.ts";
import type { ProxmoxApi, ProxmoxSize } from "./proxmox.ts";

/** This record is one need of the Proxmox provider: a path of Proxmox VE, and the privileges that give the need. */
export interface PrivilegeNeed {
  /** This field is the path of the permission, for example `/pool/runners`. */
  readonly path: string;
  /** This list has the privileges that give the need. The token needs only one of them. */
  readonly anyOf: readonly string[];
  /** This field tells what the provider does with the privilege. */
  readonly use: string;
}

/** This record has the options of the Proxmox provider that change its needs. */
export interface PrivilegeOptions {
  /** This field is the pool of the machines. */
  readonly pool: string;
  /** This field has the template of each size of a machine. */
  readonly sizes: Readonly<Record<string, ProxmoxSize>>;
  /** This field is the prefix of the MAC addresses. It is absent or `null` when the provider does not change a MAC address. */
  readonly macPrefix?: string | null;
  /** This optional field is `false` when the provider does not read the memory of the machines. */
  readonly memory?: boolean;
}

/** This function gives the one or two templates of a size. */
const templatesOf = ({ template, secondTemplate }: ProxmoxSize): readonly number[] => (secondTemplate === undefined ? [template] : [template, secondTemplate]);

/** This record is the result of the check of the privileges. */
export interface PrivilegeCheck {
  /** This field is `true` when the token has each privilege that the provider needs. */
  readonly pass: boolean;
  /** This list has a sentence for each need that the token does not have. */
  readonly problems: readonly string[];
  /**
   * This list has a sentence for each fault of a template that its pair replaces. The machines come from the other template of the pair.
   * The check passes with a warning. The field is absent when there is none.
   */
  readonly warnings?: readonly string[];
}

/**
 * This function gives the privileges that the Proxmox provider needs with its options.
 *
 * - Proxmox VE 8 has the privilege `VM.Monitor` in place of the privileges `VM.GuestAgent.*`. Each of the two gives the need.
 * - The needs do not have the storage and the bridge of a template, because the options do not name them. `templateNeeds` gives them.
 *
 * @param options - The pool, the sizes and the prefix of the MAC addresses
 * @returns The needs, with one need for each path and privilege
 */
export function privilegeNeeds(options: PrivilegeOptions): readonly PrivilegeNeed[] {
  const sizes = Object.values(options.sizes);
  const needs: PrivilegeNeed[] = [];
  const pool = `/pool/${options.pool}`;
  const add = (path: string, use: string, ...anyOf: string[]): void => {
    needs.push({ path, anyOf, use });
  };
  add(pool, "finds the machines of the pool", "Pool.Audit");
  add(pool, "reads each machine", "VM.Audit");
  add(pool, "makes and deletes each machine", "VM.Allocate");
  add(pool, "starts and stops each machine", "VM.PowerMgmt");
  add(pool, "sets the tag of each machine", "VM.Config.Options");
  if (sizes.some((size) => size.cores !== undefined)) add(pool, "sets the processor cores of a size", "VM.Config.CPU");
  if (sizes.some((size) => size.memory !== undefined)) add(pool, "sets the memory of a size", "VM.Config.Memory");
  if (options.macPrefix !== undefined && options.macPrefix !== null) add(pool, "sets the MAC address of the field macPrefix", "VM.Config.Network");
  add(pool, "asks the guest agent", "VM.GuestAgent.Audit", "VM.Monitor");
  add(pool, "writes the files of each machine", "VM.GuestAgent.FileWrite", "VM.Monitor");
  if (options.memory !== false) add(pool, "reads the memory of each machine", "VM.GuestAgent.FileRead", "VM.Monitor");
  for (const template of new Set(sizes.flatMap(templatesOf))) {
    add(`/vms/${template}`, "reads the template", "VM.Audit");
    add(`/vms/${template}`, "clones the template", "VM.Clone");
  }
  return needs;
}

const DISK = /^(?:ide|sata|scsi|virtio|efidisk|tpmstate)\d+$/;
const NETWORK_DEVICE = /^net\d+$/;
const LOCAL_BRIDGE = /^vmbr\d+$/;

/**
 * This function gives the privileges that a clone of a template needs on storage and on bridges.
 *
 * - A linked clone makes a disk on the storage of each disk of the template. A CD-ROM drive makes no disk.
 * - Proxmox VE has the bridges of a node in the zone `localnetwork`. A bridge with a VLAN tag has the tag as the last part of its path.
 * - A bridge with a name that is not `vmbr` and a number can be of another zone. The function gives no need for such a bridge.
 *
 * @param config - The configuration of the template, as Proxmox VE gives it
 * @returns The needs, with one need for each path
 */
export function templateNeeds(config: Readonly<Record<string, unknown>>): readonly PrivilegeNeed[] {
  const storages = new Set<string>();
  const bridges = new Set<string>();
  for (const [key, value] of Object.entries(config)) {
    if (typeof value !== "string") continue;
    const [first = "", ...options] = value.split(",");
    if (DISK.test(key)) {
      const storage = first.replace(/^file=/, "").split(":");
      if (storage.length > 1 && storage[0] !== "" && !options.includes("media=cdrom")) storages.add(storage[0] ?? "");
    } else if (NETWORK_DEVICE.test(key)) {
      const optionOf = (name: string): string | undefined => options.find((each) => each.startsWith(`${name}=`))?.slice(name.length + 1);
      const bridge = optionOf("bridge");
      const tag = optionOf("tag");
      if (bridge !== undefined && LOCAL_BRIDGE.test(bridge)) bridges.add(tag === undefined ? bridge : `${bridge}/${tag}`);
    }
  }
  return [
    ...[...storages].map((storage): PrivilegeNeed => ({ path: `/storage/${storage}`, anyOf: ["Datastore.AllocateSpace"], use: "makes the disk of each machine" })),
    ...[...bridges].map((bridge): PrivilegeNeed => ({ path: `/sdn/zones/localnetwork/${bridge}`, anyOf: ["SDN.Use"], use: "connects each machine to the bridge" })),
  ];
}

/**
 * This function compares the privileges of the token with the needs of the Proxmox provider.
 * It sends one `GET /access/permissions` for each path of the needs, and it changes nothing. Proxmox VE lets a token read its own privileges.
 * It also reads the configuration of each template that the token can read. The configuration names the storage and the bridge of a clone.
 *
 * A refresh deletes the older template of a pair and builds it again. Before the first refresh, the second template is not there.
 * Thus a size with `secondTemplate` needs one of its two templates, and a fault of the other one is a warning.
 *
 * The answer has a key for each privilege that the token has on the path. The value of the key tells only if a path below gets it.
 *
 * @param api - The client of the API, with the token of the provider
 * @param options - The pool, the sizes and the prefix of the MAC addresses
 * @param signal - The signal that stops the requests
 * @returns The result, with a sentence for each problem
 * @throws Error when Proxmox VE gives no answer
 */
export async function checkPrivileges<Signal extends StopSignal>(api: ProxmoxApi<Signal>, options: PrivilegeOptions, signal: Signal): Promise<PrivilegeCheck> {
  const compare = async (needs: readonly PrivilegeNeed[], path: string): Promise<readonly string[]> => {
    const answer = await api.request({ method: "GET", path: "/access/permissions", parameters: { path } }, signal);
    if (answer.status !== 200 || !isObject(answer.data)) {
      return [`Proxmox VE did not give the privileges of the token on ${path}: the status ${answer.status}, ${show(answer.message)}.`];
    }
    const given = answer.data[path];
    const held = isObject(given) ? given : {};
    return needs
      .filter((need) => need.path === path && !need.anyOf.some((privilege) => Object.hasOwn(held, privilege)))
      .map((need) => `The token does not have the privilege ${need.anyOf.join(" or ")} on ${path}. The provider ${need.use} with it.`);
  };
  const compareAll = async (needs: readonly PrivilegeNeed[]): Promise<ReadonlyMap<string, readonly string[]>> => {
    const paths = [...new Set(needs.map((need) => need.path))];
    return new Map(await Promise.all(paths.map(async (path) => [path, await compare(needs, path)] as const)));
  };
  const first = await compareAll(privilegeNeeds(options));
  // A template that the token cannot read already has its problem. Its configuration gives no other one.
  const templates = new Map(Object.values(options.sizes).flatMap((size) => templatesOf(size).map((template) => [template, size.node] as const)));
  const readable = [...templates].filter(([template]) => first.get(`/vms/${template}`)?.length === 0);
  const configs = await Promise.all(
    readable.map(async ([template, node]): Promise<{ readonly needs: readonly PrivilegeNeed[]; readonly problems: readonly string[] }> => {
      const answer = await api.request({ method: "GET", path: `/nodes/${node}/qemu/${template}/config`, parameters: {} }, signal);
      if (answer.status === 200 && isObject(answer.data)) return { needs: templateNeeds(answer.data), problems: [] };
      return { needs: [], problems: [`Proxmox VE did not give the configuration of the template ${template}: the status ${answer.status}, ${show(answer.message)}.`] };
    }),
  );
  const byPath = new Map(configs.flatMap((each) => each.needs).map((need) => [need.path, need]));
  const second = await compareAll([...byPath.values()]);
  const configProblems = new Map(readable.map(([template], index) => [template, configs[index]?.problems ?? []] as const));
  const faultsOf = (template: number): readonly string[] => [...(first.get(`/vms/${template}`) ?? []), ...(configProblems.get(template) ?? [])];
  const needed = new Set(
    Object.values(options.sizes).flatMap((size) => {
      const pair = templatesOf(size);
      const good = pair.filter((template) => faultsOf(template).length === 0);
      return good.length === 0 ? pair : good;
    }),
  );
  const spare = [...templates.keys()].filter((template) => !needed.has(template));
  const spares = new Set(spare.map((template) => `/vms/${template}`));
  const problems = [
    ...[...first].flatMap(([path, each]) => (spares.has(path) ? [] : each)),
    ...[...configProblems].flatMap(([template, each]) => (needed.has(template) ? each : [])),
    ...[...second.values()].flat(),
  ];
  const warnings = spare.flatMap(faultsOf);
  return { pass: problems.length === 0, problems, ...(warnings.length === 0 ? {} : { warnings }) };
}
