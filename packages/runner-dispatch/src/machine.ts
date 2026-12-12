import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { MACHINE_FILES, type MachineFiles } from "./proxmox.ts";

/**
 * The programs of a one-job machine. The image of a machine starts them with the Node.js of the runner program.
 * The service of the machine starts `startRunner` when the dispatcher writes the configuration through the guest agent.
 * A timer starts `idleStop` when no configuration comes.
 */

/** This type gives the paths and the user of the programs on a machine. */
export interface MachineLayout extends MachineFiles {
  /** This field is the mark that `startRunner` writes before the job. `idleStop` does not stop a machine with it. */
  readonly started: string;
  /** This field is the start script of the runner program. */
  readonly runner: string;
  /** This field is the job-started script of the runner program (`ACTIONS_RUNNER_HOOK_JOB_STARTED`). */
  readonly hook: string;
  /** This field is the user of the runner program. */
  readonly user: string;
}

/** This constant is the layout of a machine of the image `image/proxmox`. The files are those of the provider. */
export const MACHINE_LAYOUT: MachineLayout = Object.freeze({
  ...MACHINE_FILES,
  started: "/run/runner-dispatch/started",
  runner: "/opt/actions-runner/run.sh",
  hook: "/opt/runner-dispatch/job-started.sh",
  user: "runner",
});

/** This type gives the operations of a machine that the programs use. The tests give stand-ins. */
export interface MachinePorts {
  /** This function gives the size of a file in bytes, or 0 when the file is missing. */
  size(path: string): number;
  /** This function gives the text of a file. It throws when it cannot read the file. */
  read(path: string): string;
  /** This function tells if a file is there. */
  exists(path: string): boolean;
  /** This function removes a file. A missing file is not an error. */
  remove(path: string): void;
  /** This function makes an empty file, or keeps the file that is there. */
  touch(path: string): void;
  /** This function gives a promise that ends after the time in milliseconds. */
  wait(milliseconds: number): Promise<void>;
  /** This function starts a program with its arguments and no shell, and gives its exit code. */
  start(argv: readonly [string, ...string[]]): Promise<number>;
  /** This function stops the machine. */
  powerOff(): Promise<void>;
  /** This function writes a line to the log of the machine. */
  log(line: string): void;
}

/** This type gives the reads of the configuration before the start of the runner. */
export interface ConfigurationReads {
  /** This field is the most pairs of reads of the size. */
  readonly tries: number;
  /** This field is the time between the two reads of a pair, in milliseconds. */
  readonly pause: number;
}

/** This constant gives 20 pairs of reads with 500 milliseconds between them: at most 10 seconds. */
export const CONFIGURATION_READS: ConfigurationReads = Object.freeze({ tries: 20, pause: 500 });

/**
 * This function reads the configuration when its size is the same in two reads. A write of the guest agent can start
 * the service before its last byte. The function gives `""` when no read is stable or the file is missing.
 */
async function readConfiguration(path: string, ports: MachinePorts, reads: ConfigurationReads): Promise<string> {
  for (let attempt = 0; attempt < reads.tries; attempt++) {
    const first = ports.size(path);
    await ports.wait(reads.pause);
    const second = ports.size(path);
    if (first > 0 && first === second) {
      try {
        // The end line breaks go, as the shell gives a value of `$(cat file)`.
        return ports.read(path).replace(/\n+$/, "");
      } catch {
        return "";
      }
    }
  }
  return "";
}

/**
 * This function starts the one job of a machine, and then stops the machine.
 *
 * The function removes the configuration file before the runner program starts, so no step of the job can read it.
 * It writes the mark `started`, so the timer of `idleStop` does not stop the machine during the job.
 * It gives the configuration to the runner program as one argument, with no shell, so each byte arrives unchanged.
 * It stops the machine also when the configuration is empty or the settings of the check are missing.
 *
 * @param layout - The paths and the user of the machine
 * @param ports - The operations of the machine
 * @param reads - The reads of the configuration
 * @returns The exit code of the runner program, or 1 when the runner program did not start
 */
export async function startRunner(
  layout: MachineLayout,
  ports: MachinePorts,
  reads: ConfigurationReads = CONFIGURATION_READS,
): Promise<number> {
  const configuration = await readConfiguration(layout.configuration, ports, reads);
  ports.remove(layout.configuration);
  ports.touch(layout.started);
  const refusal =
    configuration.length === 0
      ? "the configuration is empty"
      : ports.exists(layout.check)
        ? undefined
        : "the settings of the check are missing";
  if (refusal !== undefined) {
    ports.log(`${refusal}, so the runner program does not start`);
    await ports.powerOff();
    return 1;
  }
  const code = await ports.start([
    "runuser",
    "-u",
    layout.user,
    "--",
    "env",
    `ACTIONS_RUNNER_HOOK_JOB_STARTED=${layout.hook}`,
    layout.runner,
    "--jitconfig",
    configuration,
  ]);
  ports.log(`the runner program ended with code ${code}`);
  await ports.powerOff();
  return code;
}

/**
 * This function stops a machine that got no configuration before its timer. Thus a machine with no dispatcher does not
 * operate on. It does not stop a machine that has the mark `started`.
 *
 * @param layout - The paths of the machine
 * @param ports - The operations of the machine
 * @returns True when the function stopped the machine
 */
export async function idleStop(layout: Pick<MachineLayout, "started">, ports: MachinePorts): Promise<boolean> {
  if (ports.exists(layout.started)) return false;
  ports.log("no configuration came, so the machine stops");
  await ports.powerOff();
  return true;
}

/**
 * This function gives the operations of the machine on Node.js. A program that does not start gives the code 127, as
 * a shell does.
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
