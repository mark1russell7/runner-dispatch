import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import type { MachinePorts } from "../machine.ts";

/**
 * This function gives the operations of the machine on Node.js. The programs of a machine use it. A program that does
 * not start gives the code 127, as a shell does.
 *
 * @param log - The writer of the lines of the log
 * @param powerOff - The command that stops the machine
 * @returns The operations of the machine
 */
export function nodePorts(
  log: (line: string) => void,
  powerOff: readonly [string, ...string[]] = ["/usr/bin/systemctl", "poweroff"],
): MachinePorts {
  const start = (argv: readonly [string, ...string[]]): Promise<number> =>
    new Promise((resolve) => {
      const [command, ...args] = argv;
      const child = spawn(command, args, { stdio: "inherit" });
      child.once("error", (error) => {
        log(`${command} did not start: ${error.message}`);
        resolve(127);
      });
      child.once("exit", (code, signal) => {
        if (code === null) log(`${command} ended with the signal ${signal ?? "unknown"}`);
        resolve(code ?? 1);
      });
    });
  return {
    size: (path) => {
      try {
        return statSync(path).size;
      } catch {
        return 0;
      }
    },
    read: (path) => readFileSync(path, "utf8"),
    exists: (path) => existsSync(path),
    remove: (path) => rmSync(path, { force: true }),
    touch: (path) => closeSync(openSync(path, "a")),
    wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    start,
    powerOff: async () => {
      await start(powerOff);
    },
    log,
  };
}
