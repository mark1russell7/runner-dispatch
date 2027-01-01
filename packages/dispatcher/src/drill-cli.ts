/**
 * The command `runner-dispatch-drill`: it prepares the Proxmox VE node that it operates on, does the drill, and writes the record.
 * The drill is the procedure `proxmox.drill` of `@procedures/client`. The command is a call of this procedure in its own process.
 */
import { errorMessage } from "@mark1russell7/text";
import { redactSecrets } from "@mark1russell7/text/redact";
import { Client, LocalTransport, pathToMethod, ProcedureRegistry } from "@procedures/client";
import type { CliIo } from "./cli.ts";
import { DRILL_LIMITS, drillProvider, type DrillCell, type DrillLimits, type DrillPorts, type DrillRecord } from "./drill.ts";
import { API_START, API_STOP, cleanNode, DRILL_POOL, DRILL_TEMPLATE, NODE_URL, nodeTasks, nodeVmids, prepareNode, runSteps, type NodeFacts, type NodePorts, type NodeStep } from "./drill-node.ts";
import { DRILL_PATH, drillModule } from "./drill-procedure.ts";
import { proxmoxTransport } from "./transport.ts";

/** This constant is the help text of the command. */
export const DRILL_USAGE: string = [
  "Usage: runner-dispatch-drill --this-node [--out <file>]",
  "",
  "The command makes, starts and removes machines with the Proxmox provider on the Proxmox VE node that it runs on.",
  "It stops the API of this node in the middle of some requests. It refuses a node that has a VM.",
  "At its end it removes its token, its template and its pool. The storage \"local\" keeps the content type images.",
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
 * This function prepares the node, does the drill, and takes the token, the template and the pool away.
 *
 * @param host - The node, its facts and the time
 * @param note - The function that gets each problem of the end, with no token
 * @returns The record, with no token
 */
export async function drillNode(host: DrillHost, note: (problem: string) => void): Promise<DrillRecord> {
  // The API starts again, and the token goes, also after an abort of the drill.
  const always: NodePorts = { ...host.ports, signal: new AbortController().signal };
  const undo: NodeStep[] = [];
  let token = "";
  const hide = (text: string): string => redactSecrets(text, token === "" ? [] : [token]);
  try {
    token = await prepareNode(host.facts, host.ports, undo);
    const record = await drillProvider(
      { url: NODE_URL, pool: DRILL_POOL, node: host.node, template: DRILL_TEMPLATE, limits: host.limits ?? DRILL_LIMITS },
      {
        token,
        transport: host.transport ?? proxmoxTransport(NODE_URL),
        server: { stop: () => runSteps(API_STOP, host.ports), start: () => runSteps(API_START, always) },
        vmids: () => nodeVmids(host.ports),
        tasks: () => nodeTasks(host.ports),
        now: host.now,
        wait: host.wait,
        signal: host.ports.signal,
      },
    );
    return JSON.parse(hide(JSON.stringify(record))) as DrillRecord;
  } catch (error) {
    throw new Error(hide(errorMessage(error)));
  } finally {
    for (const problem of await cleanNode(undo, always)) note(hide(problem));
  }
}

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
  let clean = true;
  const registry = new ProcedureRegistry();
  registry.registerModule(
    drillModule(() =>
      drillNode(host, (problem) => {
        clean = false;
        io.err(problem);
      }),
    ),
  );
  let record: DrillRecord;
  try {
    record = await new Client({ transport: new LocalTransport({ registry }) }).call<object, DrillRecord>(pathToMethod([...DRILL_PATH]), {});
  } catch (error) {
    io.err(errorMessage(error));
    return 1;
  }
  for (const cell of record.cells) io.err(cellLine(cell));
  const text = JSON.stringify(record, null, 2);
  let written = true;
  if (command.out === null) io.out(text);
  else {
    try {
      await io.writeText(command.out, `${text}\n`);
    } catch (error) {
      // The record goes to stdout, so the facts of the drill stay.
      io.err(`The command cannot write the file ${command.out}: ${errorMessage(error)}`);
      io.out(text);
      written = false;
    }
  }
  return record.ok && clean && written ? 0 : 1;
}
