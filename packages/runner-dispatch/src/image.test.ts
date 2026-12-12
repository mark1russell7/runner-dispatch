// The tests of the image of a machine (image/proxmox). They examine the files of the guest and the cloud-init file of
// the build, and they tie the paths of the image to the defaults of the provider and the programs of the package. The
// tests in machine.test.ts start the programs of a machine.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { MACHINE_LAYOUT } from "./machine.ts";
import { MACHINE_FILES } from "./proxmox.ts";

// Each test starts bash one or more times. On a slow or busy host, one start can take seconds, so the 5 seconds of a
// test are too short.
vi.setConfig({ testTimeout: 60_000 });

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const image = join(pkg, "image", "proxmox");
const guest = (file: string): string => join(image, "guest", file);
const text = (file: string): string => readFileSync(file, "utf8");

/** The Node.js of the runner program. The units and the job-started script start the programs with it. */
const NODE = "/opt/actions-runner/externals/node24/bin/node";
/** The folder of the programs of the package on a machine. */
const PROGRAMS = "/opt/runner-dispatch/package/build/cli";
/** The programs of a machine: each is a file of src/cli and an entry of the build. */
const MACHINE_PROGRAMS = ["job-started", "start-runner", "idle-stop"] as const;

/** The files of the folder guest. The build puts each of them into the cloud-init file. */
const GUEST_FILES = [
  "install.sh",
  "job-started.sh",
  "runner-dispatch.path",
  "runner-dispatch.service",
  "runner-dispatch-idle.service",
  "runner-dispatch-idle.timer",
  "runner-dispatch.tmpfiles",
  "10-runner.network",
];

/**
 * This function starts a script with bash and the environment, and gives its exit code and its output. A script that
 * does not end in 60 seconds fails the test with its reason, so a stuck start does not stop the run.
 */
function bash(args: readonly string[], env: Record<string, string>): { code: number | null; stderr: string; stdout: string } {
  const result = spawnSync("bash", args, { env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  if (result.error !== undefined) {
    throw new Error(`bash ${args.join(" ")} did not end: ${result.error.message}`);
  }
  return { code: result.status, stderr: result.stderr, stdout: result.stdout };
}

describe("the files of the image", () => {
  it("has scripts that bash can read", () => {
    for (const file of ["install.sh", "job-started.sh"].map(guest).concat(join(image, "build-template.sh"))) {
      expect(bash(["-n", file], {}).code, file).toBe(0);
    }
  });

  it("uses the paths of the provider and of the layout of a machine", () => {
    expect(dirname(MACHINE_FILES.configuration)).toBe("/run/runner-dispatch");
    expect(text(guest("runner-dispatch.path"))).toContain(`PathExists=${MACHINE_FILES.configuration}`);
    expect(text(guest("job-started.sh"))).toContain(MACHINE_FILES.check);
    expect(text(guest("runner-dispatch.tmpfiles")).trim()).toBe(`d ${dirname(MACHINE_LAYOUT.started)} 0750 root ${MACHINE_LAYOUT.user} -`);
    const install = text(guest("install.sh"));
    expect(install).toContain(`install -m 0755 "$here/job-started.sh" ${MACHINE_LAYOUT.hook}`);
    expect(install).toContain(`tar -xzf /tmp/runner.tar.gz -C ${dirname(MACHINE_LAYOUT.runner)}`);
    expect(install).toContain(`useradd --create-home --shell /bin/bash ${MACHINE_LAYOUT.user}`);
  });

  it("starts each program of the package that the install and the smoke check examine", () => {
    const build = text(join(pkg, "tsdown.config.ts"));
    const install = text(guest("install.sh"));
    const template = text(join(image, "build-template.sh"));
    expect(install).toContain(`for program in ${MACHINE_PROGRAMS.join(" ")}; do`);
    expect(install).toContain(`test -f "${PROGRAMS}/$program.js"`);
    for (const program of MACHINE_PROGRAMS) {
      expect(build, program).toContain(`"src/cli/${program}.ts"`);
      expect(template, program).toContain(`test -f ${PROGRAMS}/${program}.js`);
    }
    expect(text(guest("job-started.sh"))).toContain(`exec ${NODE} ${PROGRAMS}/job-started.js ${MACHINE_FILES.check}`);
  });

  it("stops the machine after its job, also after a failure or a time limit", () => {
    const service = text(guest("runner-dispatch.service"));
    expect(service).toContain(`ExecStart=${NODE} ${PROGRAMS}/start-runner.js`);
    expect(service).toContain("ExecStopPost=/usr/bin/systemctl poweroff --no-block");
    expect(service).toMatch(/^RuntimeMaxSec=\d+h$/m);
    expect(text(guest("runner-dispatch-idle.service"))).toContain(`ExecStart=${NODE} ${PROGRAMS}/idle-stop.js`);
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

  it("has each file of the guest, byte for byte, and no other file", () => {
    for (const file of GUEST_FILES) {
      expect(content(file), file).toBe(text(guest(file)));
    }
    const paths = lines.filter((line) => line.startsWith("  - path: ")).map((line) => line.slice(line.lastIndexOf("/") + 1));
    expect(paths.sort()).toEqual([...GUEST_FILES, "versions.env"].sort());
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
