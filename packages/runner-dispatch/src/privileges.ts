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
}

/** This record is the result of the check of the privileges. */
export interface PrivilegeCheck {
  /** This field is `true` when the token has each privilege that the provider needs. */
  readonly pass: boolean;
  /** This list has a sentence for each need that the token does not have. */
  readonly problems: readonly string[];
}

/**
 * This function gives the privileges that the Proxmox provider needs with its options.
 *
 * - Proxmox VE 8 has the privilege `VM.Monitor` in place of the privileges `VM.GuestAgent.*`. Each of the two gives the need.
 * - The needs do not have the storage and the bridge of a template, because the options do not name them.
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
  for (const template of new Set(sizes.map((size) => size.template))) {
    add(`/vms/${template}`, "reads the template", "VM.Audit");
    add(`/vms/${template}`, "clones the template", "VM.Clone");
  }
  return needs;
}

/**
 * This function compares the privileges of the token with the needs of the Proxmox provider.
 * It sends one `GET /access/permissions` for each path of the needs, and it changes nothing. Proxmox VE lets a token read its own privileges.
 * The answer has a key for each privilege that the token has on the path. The value of the key tells only if a path below gets it.
 *
 * @param api - The client of the API, with the token of the provider
 * @param options - The pool, the sizes and the prefix of the MAC addresses
 * @param signal - The signal that stops the requests
 * @returns The result, with a sentence for each problem
 * @throws Error when Proxmox VE gives no answer
 */
export async function checkPrivileges<Signal extends StopSignal>(api: ProxmoxApi<Signal>, options: PrivilegeOptions, signal: Signal): Promise<PrivilegeCheck> {
  const needs = privilegeNeeds(options);
  const paths = [...new Set(needs.map((need) => need.path))];
  const problems = await Promise.all(
    paths.map(async (path): Promise<readonly string[]> => {
      const answer = await api.request({ method: "GET", path: "/access/permissions", parameters: { path } }, signal);
      if (answer.status !== 200 || !isObject(answer.data)) {
        return [`Proxmox VE did not give the privileges of the token on ${path}: the status ${answer.status}, ${show(answer.message)}.`];
      }
      const given = answer.data[path];
      const held = isObject(given) ? given : {};
      return needs
        .filter((need) => need.path === path && !need.anyOf.some((privilege) => Object.hasOwn(held, privilege)))
        .map((need) => `The token does not have the privilege ${need.anyOf.join(" or ")} on ${path}. The provider ${need.use} with it.`);
    }),
  );
  const all = problems.flat();
  return { pass: all.length === 0, problems: all };
}
