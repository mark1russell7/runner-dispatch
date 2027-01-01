/**
 * The command `runner-dispatch-drill`: it prepares the Proxmox VE node that it runs on, does the drill, and writes the record.
 */
import { errorMessage } from "@mark1russell7/text";
import { redactSecrets } from "@mark1russell7/text/redact";
import type { CliIo } from "./cli.ts";
import { DRILL_LIMITS, drillProvider, type DrillCell, type DrillLimits, type DrillPorts } from "./drill.ts";
import { API_START, API_STOP, DRILL_POOL, DRILL_TEMPLATE, NODE_URL, nodeVmids, prepareNode, runSteps, type NodeFacts, type NodePorts } from "./drill-node.ts";
import { proxmoxTransport } from "./transport.ts";

/** This constant is the help text of the command. */
export const DRILL_USAGE: string = [
  "Usage: runner-dispatch-drill --this-node [--out <file>]",
  "",
  "The command makes, starts and removes machines with the Proxmox provider on the Proxmox VE node that it runs on.",
  "It stops the API of this node in the middle of some requests. It refuses a node that has a VM.",
  "",
  "  --this-node   Confirms that the command can change this node. The option is necessary.",
  "  --out <file>  Writes the record to a file, and not to stdout.",
].join("\n");

/** This type is the meaning of the arguments of the command. */
export type DrillCommand = { readonly kind: "help" } | { readonly kind: "usage"; readonly problem: string } | { readonly kind: "drill"; readonly out: string | null };

/** This function reads the arguments of the command. */
export function parseDrillCommand(args: readonly string[]): DrillCommand {
  if (args.includes("-h") || args.includes("--help")) return { kind: "help" };
  let confirmed = false;
  let out: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--this-node") {
      confirmed = true;
      continue;
    }
    if (arg !== "--out") return { kind: "usage", problem: `The argument ${arg} is not an option of the command.` };
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) return { kind: "usage", problem: "The option --out has no value." };
    out = value;
    index += 1;
  }
  return confirmed ? { kind: "drill", out } : { kind: "usage", problem: "The command has no option --this-node." };
}

/** This record has the parts of Node.js that the command uses. */
export interface DrillIo extends Pick<CliIo, "out" | "err"> {
  /** This function writes a text file. */
  writeText(path: string, content: string): Promise<void>;
}

/** This record has the node, its facts and the time of a drill. A test replaces the transport and the limits. */
export interface DrillHost extends Pick<DrillPorts, "now" | "wait"> {
  readonly facts: NodeFacts;
  /** This field is the name of the node in Proxmox VE. */
  readonly node: string;
  readonly ports: NodePorts;
  readonly transport?: DrillPorts["transport"];
  readonly limits?: DrillLimits;
}

/** This function gives one line about a cell. */
const cellLine = (cell: DrillCell): string =>
  `${cell.ok ? "ok  " : "FAIL"} ${cell.cut === null ? "life" : `API stops in the ${cell.cut}`}: ${cell.left.length === 0 ? "no VM stays behind" : `the VMs ${cell.left.join(", ")} stay behind`}`;

/**
 * This function is the command.
 *
 * @param args - The arguments after the name of the command
 * @param io - The two outputs and the write of a file
 * @param host - The node, its facts and the time
 * @returns The exit code: 0 for a good drill, 1 for a problem or a cell that is not good, 2 for a bad command
 */
export async function drillMain(args: readonly string[], io: DrillIo, host: DrillHost): Promise<number> {
  const command = parseDrillCommand(args);
  if (command.kind === "help") {
    io.out(DRILL_USAGE);
    return 0;
  }
  if (command.kind === "usage") {
    io.err(command.problem);
    io.err(DRILL_USAGE);
    return 2;
  }
  let token = "";
  // The API starts again also after an abort of the drill.
  const always: NodePorts = { ...host.ports, signal: new AbortController().signal };
  try {
    token = await prepareNode(host.facts, host.ports);
    const record = await drillProvider(
      { url: NODE_URL, pool: DRILL_POOL, node: host.node, template: DRILL_TEMPLATE, limits: host.limits ?? DRILL_LIMITS },
      {
        token,
        transport: host.transport ?? proxmoxTransport(NODE_URL),
        server: { stop: () => runSteps(API_STOP, host.ports), start: () => runSteps(API_START, always) },
        vmids: () => nodeVmids(host.ports),
        now: host.now,
        wait: host.wait,
        signal: host.ports.signal,
      },
    );
    const text = redactSecrets(JSON.stringify(record, null, 2), [token]);
    if (command.out === null) io.out(text);
    else await io.writeText(command.out, `${text}\n`);
    for (const cell of record.cells) io.err(cellLine(cell));
    return record.ok ? 0 : 1;
  } catch (error) {
    io.err(redactSecrets(errorMessage(error), token === "" ? [] : [token]));
    return 1;
  }
}
