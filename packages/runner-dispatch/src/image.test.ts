// The tests of the image of a machine (image/proxmox). They start the scripts of the guest with bash and stand-ins for
// the runner program and the stop of the machine. They also tie the paths of the image to the defaults of the provider.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { MACHINE_FILES } from "./proxmox.ts";

// Each test starts bash one or more times. On a slow or busy host, one start can take seconds, so the 5 seconds of a
// test are too short.
vi.setConfig({ testTimeout: 60_000 });

const image = resolve(dirname(fileURLToPath(import.meta.url)), "..", "image", "proxmox");
const guest = (file: string): string => join(image, "guest", file);
const text = (file: string): string => readFileSync(file, "utf8");

const temp = mkdtempSync(join(tmpdir(), "runner-image-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
let worlds = 0;

/**
 * This function starts a script with bash and the environment, and gives its exit code and its error output. A script
 * that does not end in 60 seconds fails the test with its reason, so a stuck start does not stop the run.
 */
function bash(args: readonly string[], env: Record<string, string>): { code: number | null; stderr: string; stdout: string } {
  const result = spawnSync("bash", args, { env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  if (result.error !== undefined) {
    throw new Error(`bash ${args.join(" ")} did not end: ${result.error.message}`);
  }
  return { code: result.status, stderr: result.stderr, stdout: result.stdout };
}

interface World {
  readonly dir: string;
  readonly log: string;
  readonly poweroff: string;
  readonly env: Record<string, string>;
}

/** This function makes a folder of the configuration, a stand-in runner program with `code`, and a stand-in stop. */
function world(code = 0): World {
  const root = join(temp, String(worlds++));
  const dir = join(root, "run");
  const runner = join(root, "runner");
  mkdirSync(dir, { recursive: true });
  mkdirSync(runner, { recursive: true });
  const log = join(root, "run.log");
  const poweroff = join(root, "poweroff");
  // The stand-in writes its arguments, the hook variable, and whether the configuration file is still there.
  writeFileSync(
    join(runner, "run.sh"),
    [
      "#!/bin/bash",
      `{ printf '%s\\n' "$@"; echo "hook=$ACTIONS_RUNNER_HOOK_JOB_STARTED"; [ -e "${dir}/configuration" ] && echo file=present || echo file=absent; } > "${log}"`,
      `exit ${code}`,
      "",
    ].join("\n"),
  );
  chmodSync(join(runner, "run.sh"), 0o755);
  return {
    dir,
    log,
    poweroff,
    env: { RD_DIR: dir, RD_RUNNER: runner, RD_HOOK: "/hook.sh", RD_USER: "", RD_POWEROFF: `touch ${poweroff}`, RD_PAUSE: "0" },
  };
}

const START = guest("start-runner.sh");

describe("start-runner.sh", () => {
  it("starts the runner with the configuration, removes the file first, and stops the machine after the job", () => {
    const w = world();
    writeFileSync(join(w.dir, "configuration"), "eyJqaXQiOiJjb25maWcifQ==");
    writeFileSync(join(w.dir, "check.json"), "{}");
    const result = bash([START], w.env);
    expect(result.code).toBe(0);
    expect(text(w.log).split("\n")).toEqual(["--jitconfig", "eyJqaXQiOiJjb25maWcifQ==", "hook=/hook.sh", "file=absent", ""]);
    expect(existsSync(join(w.dir, "configuration"))).toBe(false);
    expect(existsSync(join(w.dir, "started"))).toBe(true);
    expect(existsSync(w.poweroff)).toBe(true);
  });

  it("gives the exit code of the runner program, and stops the machine also after a failure", () => {
    const w = world(3);
    writeFileSync(join(w.dir, "configuration"), "abc");
    writeFileSync(join(w.dir, "check.json"), "{}");
    expect(bash([START], w.env).code).toBe(3);
    expect(existsSync(w.poweroff)).toBe(true);
  });

  it("starts no runner for an empty configuration or with no settings of the check", () => {
    const empty = world();
    writeFileSync(join(empty.dir, "configuration"), "");
    writeFileSync(join(empty.dir, "check.json"), "{}");
    const noCheck = world();
    writeFileSync(join(noCheck.dir, "configuration"), "abc");
    for (const [w, reason] of [
      [empty, "the configuration is empty"],
      [noCheck, "the settings of the check are missing"],
    ] as const) {
      const result = bash([START], w.env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(existsSync(w.log)).toBe(false);
      expect(existsSync(join(w.dir, "configuration"))).toBe(false);
      expect(existsSync(w.poweroff)).toBe(true);
    }
  });

  it("gives each configuration to the runner byte for byte", () => {
    // The configuration of GitHub is base64 text. The seed keeps the samples the same in each run.
    fc.assert(
      fc.property(fc.base64String({ minLength: 4, maxLength: 4000 }), (config) => {
        const w = world();
        writeFileSync(join(w.dir, "configuration"), config);
        writeFileSync(join(w.dir, "check.json"), "{}");
        expect(bash([START], w.env).code).toBe(0);
        expect(text(w.log).split("\n")[1]).toBe(config);
      }),
      { numRuns: 25, seed: 1212, endOnFailure: true },
    );
    // Each run starts bash three times. On a slow host, 25 runs take more than the 5 seconds of a test.
  }, 120_000);
});

describe("idle-stop.sh", () => {
  it("stops a machine that got no configuration, and leaves a machine with a job", () => {
    const idle = world();
    expect(bash([guest("idle-stop.sh")], idle.env).code).toBe(0);
    expect(existsSync(idle.poweroff)).toBe(true);
    const busy = world();
    writeFileSync(join(busy.dir, "started"), "");
    expect(bash([guest("idle-stop.sh")], busy.env).code).toBe(0);
    expect(existsSync(busy.poweroff)).toBe(false);
  });
});

describe("the files of the image", () => {
  it("has scripts that bash can read", () => {
    for (const file of ["install.sh", "start-runner.sh", "job-started.sh", "idle-stop.sh"].map(guest).concat(join(image, "build-template.sh"))) {
      expect(bash(["-n", file], {}).code, file).toBe(0);
    }
  });

  it("uses the paths of the provider", () => {
    expect(dirname(MACHINE_FILES.configuration)).toBe("/run/runner-dispatch");
    expect(text(guest("runner-dispatch.path"))).toContain(`PathExists=${MACHINE_FILES.configuration}`);
    expect(text(guest("job-started.sh"))).toContain(MACHINE_FILES.check);
    expect(text(guest("runner-dispatch.tmpfiles")).trim()).toBe("d /run/runner-dispatch 0750 root runner -");
    expect(text(guest("start-runner.sh"))).toContain("dir=${RD_DIR:-/run/runner-dispatch}");
  });

  it("starts the check program that the install examines", () => {
    const program = "/opt/runner-dispatch/package/build/cli/job-started.js";
    expect(text(guest("job-started.sh"))).toContain(program);
    expect(text(guest("install.sh"))).toContain(`test -f ${program}`);
    expect(text(join(image, "build-template.sh"))).toContain(`test -f ${program}`);
  });

  it("stops the machine after its job, also after a failure or a time limit", () => {
    const service = text(guest("runner-dispatch.service"));
    expect(service).toContain("ExecStart=/opt/runner-dispatch/start-runner.sh");
    expect(service).toContain("ExecStopPost=/usr/bin/systemctl poweroff --no-block");
    expect(service).toMatch(/^RuntimeMaxSec=\d+h$/m);
    expect(text(guest("runner-dispatch-idle.timer"))).toMatch(/^OnBootSec=\d+min$/m);
  });
});

describe("build-template.sh --print-user-data", () => {
  const result = bash([join(image, "build-template.sh"), "--print-user-data"], {});
  const lines = result.stdout.split("\n");
  /** This function gives the decoded content of the entry of one path of the file. */
  const content = (path: string): string | undefined => {
    const at = lines.indexOf(`  - path: /var/lib/runner-dispatch-image/${path}`);
    const line = at < 0 ? undefined : lines[at + 3];
    return line?.startsWith("    content: ") === true ? Buffer.from(line.slice("    content: ".length), "base64").toString("utf8") : undefined;
  };

  it("is a cloud-init file that starts install.sh", () => {
    expect(result.code, result.stderr).toBe(0);
    expect(lines[0]).toBe("#cloud-config");
    expect(lines).toContain("  - [bash, /var/lib/runner-dispatch-image/install.sh]");
  });

  it("has each file of the guest, byte for byte", () => {
    const files = ["install.sh", "start-runner.sh", "job-started.sh", "idle-stop.sh", "runner-dispatch.path", "runner-dispatch.service"];
    for (const file of files.concat(["runner-dispatch-idle.service", "runner-dispatch-idle.timer", "runner-dispatch.tmpfiles", "10-runner.network"])) {
      expect(content(file), file).toBe(text(guest(file)));
    }
  });

  it("has a fixed version and hash for each download", () => {
    const versions = content("versions.env") ?? "";
    expect(versions).toMatch(/^RUNNER_VERSION=\d+\.\d+\.\d+$/m);
    expect(versions).toMatch(/^RUNNER_SHA256=[0-9a-f]{64}$/m);
    expect(versions).toMatch(/^PACKAGE_VERSION=\d+\.\d+\.\d+$/m);
    expect(versions).toMatch(/^PACKAGE_SHA512=[0-9a-f]{128}$/m);
    expect(text(join(image, "build-template.sh"))).toMatch(/^IMAGE_SHA512=[0-9a-f]{128}$/m);
  });
});
