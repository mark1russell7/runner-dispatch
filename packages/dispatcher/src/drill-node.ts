/**
 * The Proxmox VE node of a drill. This module has the commands that prepare the node, the control of its API, and the list of its VMs.
 *
 * The commands are data: a program and its arguments, with no shell. They need root on the node.
 * The template is a small VM with no operating system. It boots the kernel of the node with an initramfs that has only the guest agent of QEMU.
 * It needs no download of an image and no network.
 */
import { errorMessage } from "@mark1russell7/text";
import type { CommandOptions, CommandResult } from "@procedures/shell/command";

/** This constant is the base URL of the API on its own node. */
export const NODE_URL = "https://127.0.0.1:8006";

/** This constant is the pool of the machines of a drill. */
export const DRILL_POOL = "runners";

/** This constant is the VMID of the template of a drill. */
export const DRILL_TEMPLATE = 9000;

/** This constant is the folder of the configuration files of the VMs of a node. */
export const VM_FOLDER = "/etc/pve/qemu-server";

/** This constant is the folder of the logs of the tasks of a node. Each task has one file with its id, in a folder with one hexadecimal digit. */
export const TASK_FOLDER = "/var/log/pve/tasks";

/** This record is one command of the preparation. */
export interface NodeStep {
  readonly command: string;
  readonly args: readonly string[];
  /** This field is the working folder of the command. */
  readonly cwd?: string;
  /** This field is `true` for a command that can fail. The next command then tells the problem. */
  readonly canFail?: boolean;
  /** This field is the command that takes the result of this command away at the end of a drill. */
  readonly undo?: NodeStep;
}

/** This record is one file of the preparation. */
export interface NodeFile {
  readonly path: string;
  readonly content: string;
  readonly mode: number;
}

/** This record has the facts of a node that the commands need. */
export interface NodeFacts {
  /** This field is the release of the kernel, as `uname -r` gives it. */
  readonly release: string;
  /** This field is an empty folder for the files of the template. */
  readonly folder: string;
}

const HOOK = (root: string): string => `#!/bin/sh
# This hook puts the guest agent of QEMU in the initramfs.
case "$1" in
  prereqs)
    exit 0
    ;;
esac
. /usr/share/initramfs-tools/hook-functions
copy_exec ${root}/usr/sbin/qemu-ga /usr/sbin/qemu-ga
`;

const BOOT = `#!/bin/sh
# This script is the full work of the guest: it runs the guest agent until the VM stops.
case "$1" in
  prereqs)
    exit 0
    ;;
esac
mkdir -p /run/runner-dispatch
while true; do
  for entry in /sys/class/virtio-ports/*; do
    [ -e "$entry/name" ] || continue
    read -r name < "$entry/name"
    if [ "$name" = org.qemu.guest_agent.0 ]; then
      /usr/sbin/qemu-ga -m virtio-serial -p "/dev/\${entry##*/}" -t /run -f /run/qemu-ga.pid
    fi
  done
  sleep 1
done
`;

/** This function gives the files of the initramfs of the template. */
export function templateFiles({ folder }: NodeFacts): readonly NodeFile[] {
  return [
    { path: `${folder}/conf/initramfs.conf`, content: "MODULES=list\nBUSYBOX=auto\nCOMPRESS=gzip\n", mode: 0o644 },
    { path: `${folder}/conf/modules`, content: "virtio_pci\nvirtio_scsi\nvirtio_console\n", mode: 0o644 },
    { path: `${folder}/conf/hooks/guest-agent`, content: HOOK(`${folder}/root`), mode: 0o755 },
    { path: `${folder}/conf/scripts/init-premount/guest-agent`, content: BOOT, mode: 0o755 },
  ];
}

/** This function gives the path of the initramfs of the template. */
const initramfs = (folder: string): string => `${folder}/initrd.img`;

/**
 * This function gives the commands before the token, in order. `apt-get download` and `dpkg-deb` only unpack the guest agent.
 * They do not install it, because its package is not for a node of Proxmox VE.
 */
export function agentSteps({ folder }: NodeFacts): readonly NodeStep[] {
  return [
    // The update fails when one source needs a subscription. The lists of the other sources are then new.
    { command: "apt-get", args: ["update"], canFail: true },
    { command: "apt-get", args: ["download", "qemu-guest-agent"], cwd: `${folder}/package` },
  ];
}

/**
 * This function gives the commands that make the template and the pool, in order.
 *
 * @param facts - The release of the kernel and the folder
 * @param archive - The name of the package file in the folder `package`
 * @returns The commands
 */
export function templateSteps({ release, folder }: NodeFacts, archive: string): readonly NodeStep[] {
  const template = String(DRILL_TEMPLATE);
  const image = initramfs(folder);
  return [
    { command: "dpkg-deb", args: ["-x", `${folder}/package/${archive}`, `${folder}/root`] },
    { command: "mkinitramfs", args: ["-d", `${folder}/conf`, "-o", image, release] },
    { command: "pvesm", args: ["set", "local", "--content", "images,iso,vztmpl,backup"] },
    { command: "pveum", args: ["pool", "add", DRILL_POOL], undo: { command: "pveum", args: ["pool", "delete", DRILL_POOL] } },
    {
      command: "qm",
      undo: { command: "qm", args: ["destroy", template, "--purge"] },
      args: [
        ...["create", template, "--name", "drill-template", "--memory", "512", "--kvm", "0", "--ostype", "l26", "--agent", "enabled=1"],
        ...["--scsihw", "virtio-scsi-pci", "--scsi0", "local:1,format=qcow2"],
        ...["--args", `-kernel /boot/vmlinuz-${release} -initrd ${image} -append console=ttyS0`],
      ],
    },
    { command: "qm", args: ["template", template] },
  ];
}

/** This constant is the command that makes the token of a drill. Its output has the secret, thus no problem shows the output. */
export const TOKEN_STEP: NodeStep = Object.freeze({
  command: "pveum",
  args: ["user", "token", "add", "root@pam", "drill", "--privsep", "0", "--output-format", "json"],
  undo: { command: "pveum", args: ["user", "token", "remove", "root@pam", "drill"] },
});

/**
 * These are the commands that stop and start the API. The first command cuts the open connections, and the second command keeps the service down.
 * The daemon that does the tasks goes on. Thus the node can complete a request whose reply nobody got.
 */
export const API_STOP: readonly NodeStep[] = Object.freeze([
  { command: "systemctl", args: ["kill", "--signal=KILL", "pveproxy.service"] },
  { command: "systemctl", args: ["stop", "pveproxy.service"] },
]);

/** These are the commands that start the API again. */
export const API_START: readonly NodeStep[] = Object.freeze([
  { command: "systemctl", args: ["reset-failed", "pveproxy.service"], canFail: true },
  { command: "systemctl", args: ["start", "pveproxy.service"] },
]);

/** This type starts a program, as `runCommand` of `@procedures/shell/command` does. */
export type RunProgram = (command: string, options: CommandOptions) => Promise<CommandResult>;

/** This record has the parts of the node that a drill uses. */
export interface NodePorts {
  readonly run: RunProgram;
  /** This function gives the names in a folder. */
  readonly list: (folder: string) => Promise<readonly string[]>;
  /** This function writes a file and makes its folder. */
  readonly write: (file: NodeFile) => Promise<void>;
  /** This function makes a folder. */
  readonly folder: (path: string) => Promise<void>;
  readonly signal: AbortSignal;
}

/** This constant is the time limit of one command, in milliseconds. */
const STEP_TIMEOUT_MS = 300_000;

/** This function does one command, and gives its standard output. A problem has the command and the end of its errors. */
async function runStep(step: NodeStep, ports: NodePorts, secret = false): Promise<string> {
  const result = await ports.run(step.command, { args: step.args, cwd: step.cwd, timeout: STEP_TIMEOUT_MS, signal: ports.signal });
  if (!result.success && step.canFail !== true) {
    const reason = secret ? "" : ` ${(result.error ?? result.stderr).trim().slice(-500)}`;
    throw new Error(`The command ${step.command} ${step.args[0] ?? ""} failed with the exit code ${String(result.exitCode)}.${reason}`);
  }
  return result.stdout;
}

/**
 * This function does each command in order.
 *
 * @param steps - The commands
 * @param ports - The parts of the node
 * @param undo - The list that gets the command `undo` of each completed command, the last one first
 */
export async function runSteps(steps: readonly NodeStep[], ports: NodePorts, undo: NodeStep[] = []): Promise<void> {
  for (const step of steps) {
    await runStep(step, ports);
    if (step.undo !== undefined) undo.unshift(step.undo);
  }
}

/**
 * This function takes the token, the template and the pool of a drill away. It tries each command, also after a failure.
 *
 * @param undo - The commands, as `prepareNode` gives them
 * @param ports - The parts of the node
 * @returns Each problem
 */
export async function cleanNode(undo: readonly NodeStep[], ports: NodePorts): Promise<readonly string[]> {
  const problems: string[] = [];
  for (const step of undo) {
    try {
      await runStep(step, ports);
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }
  return problems;
}

/** This function gives the id of each task that the node started, from the names of the log files. It does not use the API. */
export async function nodeTasks({ list }: Pick<NodePorts, "list">): Promise<readonly string[]> {
  const folders = (await list(TASK_FOLDER)).filter((name) => /^[0-9A-Fa-f]$/.test(name));
  const names = await Promise.all(folders.map((name) => list(`${TASK_FOLDER}/${name}`)));
  return names.flat().filter((name) => name.startsWith("UPID:"));
}

/** This function gives the VMID of each VM and each template of the node, from the names of their files. It does not use the API. */
export async function nodeVmids({ list }: Pick<NodePorts, "list">): Promise<readonly number[]> {
  return (await list(VM_FOLDER)).flatMap((name) => {
    const found = /^(\d+)\.conf$/.exec(name);
    return found === null ? [] : [Number(found[1])];
  });
}

/** This function makes the token of a drill, and gives it in the form of the API. */
async function makeToken(ports: NodePorts, undo: NodeStep[]): Promise<string> {
  const text = await runStep(TOKEN_STEP, ports, true);
  if (TOKEN_STEP.undo !== undefined) undo.unshift(TOKEN_STEP.undo);
  let value: unknown;
  try {
    value = (JSON.parse(text) as { readonly value?: unknown } | null)?.value;
  } catch {
    value = undefined;
  }
  if (typeof value !== "string" || value === "") throw new Error("The command pveum gave no token.");
  return `root@pam!drill=${value}`;
}

/**
 * This function prepares a node for a drill: the template, the pool and the token. It refuses a node that has a VM,
 * because a drill stops the API of its node.
 *
 * @param facts - The release of the kernel and an empty folder
 * @param ports - The parts of the node
 * @param undo - The list that gets the commands for `cleanNode`. It is also correct after an error.
 * @returns The token
 */
export async function prepareNode(facts: NodeFacts, ports: NodePorts, undo: NodeStep[]): Promise<string> {
  const taken = await nodeVmids(ports);
  if (taken.length > 0) throw new Error(`The node has the VMs ${taken.join(", ")}. A drill stops the API, thus it needs a node with no VM.`);
  for (const name of ["package", "root"]) await ports.folder(`${facts.folder}/${name}`);
  for (const file of templateFiles(facts)) await ports.write(file);
  await runSteps(agentSteps(facts), ports);
  const archive = (await ports.list(`${facts.folder}/package`)).find((name) => name.endsWith(".deb"));
  if (archive === undefined) throw new Error("The command apt-get download gave no package of the guest agent.");
  await runSteps(templateSteps(facts, archive), ports, undo);
  return makeToken(ports, undo);
}
