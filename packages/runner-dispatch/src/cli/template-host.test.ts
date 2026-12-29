import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Argv, CommandResult } from "../template.ts";
import { runCommand, sshCommand, templateHost } from "./template-host.ts";

/**
 * This function reads the words of a command line as a POSIX shell reads plain words and single quotes. It is the
 * reference of the test: the quotes of sshCommand give the same words back.
 */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at] ?? "";
    if (char === " ") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (char === "'") {
      const end = line.indexOf("'", at + 1);
      if (end < 0) throw new Error("An open quote");
      word = (word ?? "") + line.slice(at + 1, end);
      at = end;
    } else if (char === "\\") {
      word = (word ?? "") + (line[at + 1] ?? "");
      at += 1;
    } else {
      if (!/[A-Za-z0-9_@%+=:,./-]/.test(char)) throw new Error(`The shell reads ${JSON.stringify(char)} as a special character.`);
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

describe("sshCommand", () => {
  it("quotes each argument for the remote shell", () => {
    expect(sshCommand("root@pve1", ["qm", "set", "9000", "--name", "a b", "it's"])).toEqual([
      "ssh",
      "-T",
      "-o",
      "BatchMode=yes",
      "--",
      "root@pve1",
      "qm set 9000 --name 'a b' 'it'\\''s'",
    ]);
  });

  it("gives the remote shell the same words back", async () => {
    const word = fc.string({ unit: "binary", minLength: 1, maxLength: 12 }).filter((text) => !text.includes("\0"));
    await fc.assert(
      fc.property(fc.array(word, { minLength: 1, maxLength: 6 }), (words) => {
        const argv = words as unknown as Argv;
        expect(shellWords(sshCommand("node", argv).at(-1) ?? "")).toEqual(words);
      }),
      { numRuns: 500, seed: 20261212 },
    );
  });

  it("refuses a destination that ssh reads as an option", () => {
    expect(() => sshCommand("-oProxyCommand=x", ["true"])).toThrow(RangeError);
    expect(() => sshCommand("", ["true"])).toThrow(RangeError);
    expect(() => sshCommand("root@pve1 x", ["true"])).toThrow(RangeError);
  });
});

describe("templateHost", () => {
  it("starts each command through ssh with a destination, and on this computer with none", async () => {
    const started: { argv: Argv; input?: string }[] = [];
    const start = async (argv: Argv, input?: string): Promise<CommandResult> => {
      started.push(input === undefined ? { argv } : { argv, input });
      return { code: 0, stdout: "", stderr: "" };
    };
    await templateHost({ ssh: "root@pve1", log: () => undefined, start }).run(["dd", "of=/x y"], "text");
    await templateHost({ log: () => undefined, start }).run(["qm", "status", "9000"]);
    expect(started).toEqual([
      { argv: ["ssh", "-T", "-o", "BatchMode=yes", "--", "root@pve1", "dd 'of=/x y'"], input: "text" },
      { argv: ["qm", "status", "9000"] },
    ]);
    expect(() => templateHost({ ssh: "-x", log: () => undefined })).toThrow(RangeError);
  });
});

describe("runCommand", () => {
  const node = process.execPath;

  it("gives the exit code and the outputs, and sends the input", async () => {
    const script = "let t='';process.stdin.on('data',(c)=>t+=c).on('end',()=>{process.stdout.write(t.toUpperCase());process.stderr.write('e');process.exitCode=3})";
    await expect(runCommand([node, "-e", script], "abc")).resolves.toEqual({ code: 3, stdout: "ABC", stderr: "e" });
  });

  it("gives 127 for a command that does not start", async () => {
    await expect(runCommand(["runner-dispatch-no-such-program"])).resolves.toMatchObject({ code: 127, stdout: "" });
  });

  it("keeps the end of a long output", async () => {
    const result = await runCommand([node, "-e", "process.stdout.write('a'.repeat(5000)+'z'.repeat(100))"], undefined, 1000);
    expect(result.stdout).toHaveLength(1000);
    expect(result.stdout.endsWith("z".repeat(100))).toBe(true);
  });
});
