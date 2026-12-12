import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { CONFIGURATION_READS, idleStop, MACHINE_LAYOUT, type MachinePorts, nodePorts, startRunner } from "./machine.ts";
import { MACHINE_FILES } from "./proxmox.ts";

/** This type is a machine of the tests: its files, the programs that started, its stops and its log. */
interface FakeMachine {
  readonly ports: MachinePorts;
  readonly files: Map<string, string>;
  readonly started: (readonly string[])[];
  /** This field has, for each start, if the configuration file was there at the start. */
  readonly configurationAtStart: boolean[];
  readonly log: string[];
  readonly waits: number[];
  stops: number;
}

/**
 * This function makes a machine with the files and the exit code of the runner program. `sizes` gives the sizes of the
 * configuration in the reads, one after the other, for a write that is not complete. After the list, the size is that of
 * the file.
 */
function machine(files: Record<string, string>, code = 0, sizes: number[] = []): FakeMachine {
  const state: FakeMachine = {
    files: new Map(Object.entries(files)),
    started: [],
    configurationAtStart: [],
    log: [],
    waits: [],
    stops: 0,
    ports: undefined as unknown as MachinePorts,
  };
  const ports: MachinePorts = {
    size: (path) => {
      if (path === MACHINE_LAYOUT.configuration && sizes.length > 0) return sizes.shift() ?? 0;
      return Buffer.byteLength(state.files.get(path) ?? "");
    },
    read: (path) => {
      const text = state.files.get(path);
      if (text === undefined) throw new Error(`no file ${path}`);
      return text;
    },
    exists: (path) => state.files.has(path),
    remove: (path) => void state.files.delete(path),
    touch: (path) => void state.files.set(path, state.files.get(path) ?? ""),
    wait: async (milliseconds) => void state.waits.push(milliseconds),
    start: async (argv) => {
      state.started.push(argv);
      state.configurationAtStart.push(state.files.has(MACHINE_LAYOUT.configuration));
      return code;
    },
    powerOff: async () => void state.stops++,
    log: (line) => void state.log.push(line),
  };
  return Object.assign(state, { ports });
}

/** This function gives the arguments of the start of the runner program with a configuration. */
const runnerArgv = (configuration: string): string[] => [
  "runuser",
  "-u",
  "runner",
  "--",
  "env",
  "ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/runner-dispatch/job-started.sh",
  "/opt/actions-runner/run.sh",
  "--jitconfig",
  configuration,
];

const ready = { [MACHINE_LAYOUT.check]: "{}" };

describe("startRunner", () => {
  it("starts the runner with the configuration, removes the file first, and stops the machine after the job", async () => {
    const m = machine({ ...ready, [MACHINE_LAYOUT.configuration]: "eyJqaXQiOiJjb25maWcifQ==" });
    expect(await startRunner(MACHINE_LAYOUT, m.ports)).toBe(0);
    expect(m.started).toEqual([runnerArgv("eyJqaXQiOiJjb25maWcifQ==")]);
    expect(m.configurationAtStart).toEqual([false]);
    expect(m.files.has(MACHINE_LAYOUT.started)).toBe(true);
    expect(m.stops).toBe(1);
    expect(m.log).toEqual(["the runner program ended with code 0"]);
  });

  it("gives the exit code of the runner program, and stops the machine also after a failure", async () => {
    const m = machine({ ...ready, [MACHINE_LAYOUT.configuration]: "abc" }, 3);
    expect(await startRunner(MACHINE_LAYOUT, m.ports)).toBe(3);
    expect(m.stops).toBe(1);
  });

  it("starts no runner for an empty or a missing configuration, or with no settings of the check", async () => {
    const cases = [
      [{ ...ready, [MACHINE_LAYOUT.configuration]: "" }, "the configuration is empty"],
      [{ ...ready }, "the configuration is empty"],
      [{ [MACHINE_LAYOUT.configuration]: "abc" }, "the settings of the check are missing"],
    ] as const;
    for (const [files, reason] of cases) {
      const m = machine(files);
      expect(await startRunner(MACHINE_LAYOUT, m.ports)).toBe(1);
      expect(m.started).toEqual([]);
      expect(m.log).toEqual([`${reason}, so the runner program does not start`]);
      expect(m.files.has(MACHINE_LAYOUT.configuration)).toBe(false);
      expect(m.files.has(MACHINE_LAYOUT.started)).toBe(true);
      expect(m.stops).toBe(1);
    }
  });

  it("reads the configuration only when its size is the same in two reads", async () => {
    // The guest agent writes the file in parts: the sizes 3 and 5 are two reads of a write that is not complete.
    const m = machine({ ...ready, [MACHINE_LAYOUT.configuration]: "abcdefgh" }, 0, [3, 5, 8]);
    expect(await startRunner(MACHINE_LAYOUT, m.ports)).toBe(0);
    expect(m.started).toEqual([runnerArgv("abcdefgh")]);
    expect(m.waits).toEqual([500, 500]);
  });

  it("stops after the last pair of reads when no configuration comes", async () => {
    const m = machine({ ...ready });
    expect(await startRunner(MACHINE_LAYOUT, m.ports)).toBe(1);
    expect(m.waits).toEqual(Array.from({ length: CONFIGURATION_READS.tries }, () => CONFIGURATION_READS.pause));
  });

  it("gives each configuration to the runner byte for byte, as one argument", async () => {
    // The configuration of GitHub is base64 text. The other strings show that no shell reads the value.
    const configuration = fc.oneof(
      fc.base64String({ minLength: 4, maxLength: 4000 }),
      fc.string({ minLength: 1, maxLength: 200, unit: "binary" }).filter((text) => !text.endsWith("\n")),
    );
    await fc.assert(
      fc.asyncProperty(configuration, async (text) => {
        const m = machine({ ...ready, [MACHINE_LAYOUT.configuration]: text });
        expect(await startRunner(MACHINE_LAYOUT, m.ports)).toBe(0);
        expect(m.started).toEqual([runnerArgv(text)]);
      }),
      { numRuns: 300, seed: 1212, endOnFailure: true },
    );
  });

  it("removes the end line breaks of the configuration, as the shell script did", async () => {
    const m = machine({ ...ready, [MACHINE_LAYOUT.configuration]: "abc\n\n" });
    expect(await startRunner(MACHINE_LAYOUT, m.ports)).toBe(0);
    expect(m.started).toEqual([runnerArgv("abc")]);
  });
});

describe("idleStop", () => {
  it("stops a machine that got no configuration, and leaves a machine with a job", async () => {
    const idle = machine({});
    expect(await idleStop(MACHINE_LAYOUT, idle.ports)).toBe(true);
    expect(idle.stops).toBe(1);
    expect(idle.log).toEqual(["no configuration came, so the machine stops"]);
    const busy = machine({ [MACHINE_LAYOUT.started]: "" });
    expect(await idleStop(MACHINE_LAYOUT, busy.ports)).toBe(false);
    expect(busy.stops).toBe(0);
  });
});

describe("MACHINE_LAYOUT", () => {
  it("uses the files of the provider, and keeps the mark in their folder", () => {
    expect(MACHINE_LAYOUT.configuration).toBe(MACHINE_FILES.configuration);
    expect(MACHINE_LAYOUT.check).toBe(MACHINE_FILES.check);
    expect(dirname(MACHINE_LAYOUT.started)).toBe(dirname(MACHINE_FILES.configuration));
  });
});

describe("nodePorts", () => {
  const temp = mkdtempSync(join(tmpdir(), "runner-machine-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));

  it("reads, makes and removes files", () => {
    const log: string[] = [];
    const ports = nodePorts((line) => log.push(line));
    const file = join(temp, "configuration");
    expect(ports.size(file)).toBe(0);
    expect(ports.exists(file)).toBe(false);
    ports.touch(file);
    expect(ports.exists(file)).toBe(true);
    writeFileSync(file, "abc");
    ports.touch(file);
    expect(ports.size(file)).toBe(3);
    expect(ports.read(file)).toBe("abc");
    ports.remove(file);
    ports.remove(file);
    expect(existsSync(file)).toBe(false);
    expect(log).toEqual([]);
  });

  it("gives the exit code of a program, 127 for a program that does not start, and stops with its command", async () => {
    const log: string[] = [];
    const mark = join(temp, "stopped");
    const ports = nodePorts((line) => log.push(line), [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(mark)}, "")`]);
    expect(await ports.start([process.execPath, "-e", "process.exit(3)"])).toBe(3);
    expect(await ports.start([join(temp, "no-such-program")])).toBe(127);
    expect(log).toHaveLength(1);
    await ports.powerOff();
    expect(readFileSync(mark, "utf8")).toBe("");
  });
});
