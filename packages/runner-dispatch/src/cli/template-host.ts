import { spawn } from "node:child_process";
import { constants } from "node:os";
import { escapeShell } from "@mark1russell7/text/shell";
import type { Argv, CommandResult, TemplateHost } from "../template.ts";

/** This constant is the largest part of each output that a result keeps, in bytes. A longer output keeps its end. */
export const OUTPUT_LIMIT = 1024 * 1024;

/** This function gives a store of the end of an output, with a limit in bytes. */
function outputTail(limit: number): { add(chunk: Buffer): void; text(): string } {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    add(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      while (size > limit && chunks.length > 1) size -= chunks.shift()?.length ?? 0;
    },
    text() {
      const all = Buffer.concat(chunks);
      return (all.length > limit ? all.subarray(all.length - limit) : all).toString("utf8");
    },
  };
}

/**
 * This function starts a command with its arguments and no shell, and gives its result. A command that does not start
 * gives the code 127, as a shell does. A command that a signal stops gives 128 plus the number of the signal.
 *
 * @param argv - The command
 * @param input - The text of the standard input. With no text, the command gets no standard input.
 * @param limit - The largest part of each output that the result keeps, in bytes
 * @returns The result
 */
export function runCommand(argv: Argv, input?: string, limit: number = OUTPUT_LIMIT): Promise<CommandResult> {
  return new Promise((resolve) => {
    const [command, ...args] = argv;
    const stdout = outputTail(limit);
    const stderr = outputTail(limit);
    let done = false;
    const end = (result: CommandResult): void => {
      if (done) return;
      done = true;
      resolve(result);
    };
    const child = spawn(command, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true });
    child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));
    child.once("error", (error) => end({ code: 127, stdout: "", stderr: `${command} did not start: ${error.message}` }));
    child.once("close", (code, signal) => {
      const number = signal === null ? 0 : (constants.signals[signal] ?? 0);
      end({ code: code ?? 128 + number, stdout: stdout.text(), stderr: stderr.text() });
    });
    if (input !== undefined && child.stdin !== null) {
      // A command that ends before it reads its input closes the pipe. Its exit code tells the result.
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    }
  });
}

/**
 * This function gives the command that starts a command on a remote node through ssh. The remote shell reads the
 * command, thus each argument goes in quotes for a POSIX shell. With BatchMode, ssh asks for no password.
 *
 * @param destination - The node, for example `root@pve1`
 * @param argv - The command on the node
 * @returns The ssh command
 * @throws RangeError when the destination is empty, starts with "-" or has a space
 */
export function sshCommand(destination: string, argv: Argv): Argv {
  if (destination === "" || destination.startsWith("-") || /\s/.test(destination)) {
    throw new RangeError(`The ssh destination ${JSON.stringify(destination)} is not a name of a node.`);
  }
  return ["ssh", "-T", "-o", "BatchMode=yes", "--", destination, argv.map((word) => escapeShell(word)).join(" ")];
}

/** This record has the settings of the node of a build. */
export interface TemplateHostOptions {
  /** This field is the ssh destination of a remote node. With no destination, the commands start on this computer. */
  readonly ssh?: string;
  /** This field is the writer of the lines of progress. */
  readonly log: (line: string) => void;
  /** This field is the starter of the commands. The tests give a stand-in. */
  readonly start?: (argv: Argv, input?: string) => Promise<CommandResult>;
}

/**
 * This function gives a node of Proxmox VE on Node.js: this computer, or a remote node through ssh.
 *
 * @param options - The settings
 * @returns The node
 */
export function templateHost(options: TemplateHostOptions): TemplateHost {
  const start = options.start ?? runCommand;
  const destination = options.ssh;
  if (destination !== undefined) sshCommand(destination, ["true"]);
  return {
    run: (argv, input) => start(destination === undefined ? argv : sshCommand(destination, argv), input),
    now: () => performance.now(),
    wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    log: options.log,
  };
}
