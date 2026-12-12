import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodePorts } from "./node-ports.ts";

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
