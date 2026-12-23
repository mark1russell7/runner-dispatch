import { createPrinter } from "@mark1russell7/text/print";
import { describe, expect, it } from "vitest";
import type { Argv, CommandResult, TemplateHost } from "../template.ts";
import { TEMPLATE_DOWNLOADS } from "../template.ts";
import { TEMPLATE_HELP, templateCommand } from "./template-command.ts";

/** This function starts the command with a printer to buffers and a node that answers each command with `answer`. */
async function start(args: readonly string[], answer: (argv: Argv) => CommandResult = () => ({ code: 0, stdout: "", stderr: "" }), files: Readonly<Record<string, string>> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const destinations: (string | undefined)[] = [];
  const host = (ssh: string | undefined): TemplateHost => {
    destinations.push(ssh);
    if (ssh?.startsWith("-") === true) throw new RangeError("not a node");
    return { run: async (argv) => answer(argv), now: () => 0, wait: async () => undefined, log: () => undefined };
  };
  const readText = async (file: string): Promise<string> => {
    const text = files[file];
    if (text === undefined) throw new Error(`no file ${file}`);
    return text;
  };
  const code = await templateCommand(args, { printer: createPrinter({ out: { write: (text) => out.push(text) }, err: { write: (text) => err.push(text) } }), host, readText });
  return { code, out: out.join(""), err: err.join(""), destinations };
}

describe("templateCommand", () => {
  it("writes the help text", async () => {
    const result = await start(["--help"]);
    expect(result).toMatchObject({ code: 0, out: `${TEMPLATE_HELP}\n`, destinations: [] });
  });

  it("writes the cloud-init file with no node", async () => {
    const result = await start(["--print-user-data"]);
    expect(result.code).toBe(0);
    expect(result.out.startsWith("#cloud-config\n{")).toBe(true);
    expect(result.destinations).toEqual([]);
  });

  it("refuses wrong arguments with the code 2, before a command on the node", async () => {
    for (const args of [["--no-such-option"], ["extra"], ["--vmid", "abc"], ["--clone", "9001"], ["--smoke", "--clone", "9000"], ["--smoke", "--clone", "x"], ["--disk-gb", "-5"], ["--refresh", "9000"], ["--refresh", "9000,9000"], ["--refresh", "9000,x"], ["--refresh", "9000,9001", "--smoke"], ["--refresh", "9000,9001", "--clone", "9001"], ["--refresh", "9000,9001", "--max-age", "x"], ["--max-age", "5"], ["--bridge", "vmbr0 x"], ["--ssh", "-oProxyCommand=x"]]) {
      const result = await start(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.err, args.join(" ")).not.toBe("");
    }
  });

  it("gives the node the ssh destination", async () => {
    await expect(start(["--ssh", "root@pve1", "--json"], (argv) => (argv[1] === "status" ? { code: 0, stdout: "", stderr: "" } : { code: 0, stdout: "template: 1\n", stderr: "" }))).resolves.toMatchObject({
      code: 0,
      out: `${JSON.stringify({ status: "exists", vmid: 9000 }, null, 2)}\n`,
      destinations: ["root@pve1"],
    });
  });

  it("tells a fresh template with the code 0, and a busy one with the code 1", async () => {
    const answer = (age: number) => (argv: Argv): CommandResult => {
      if (argv[0] === "date") return { code: 0, stdout: "1800000000\n", stderr: "" };
      if (argv[1] === "config") return { code: 0, stdout: `meta: creation-qemu=10.1.2,ctime=${1_800_000_000 - age * 3600}\ntags: runner-dispatch\ntemplate: 1\n`, stderr: "" };
      return { code: 255, stdout: "", stderr: "still in use" };
    };
    await expect(start(["--refresh", "9000,9001", "--json"], answer(2))).resolves.toMatchObject({ code: 0, out: `${JSON.stringify({ status: "fresh", current: 9000, hours: 2 }, null, 2)}\n` });
    await expect(start(["--refresh", "9000,9001", "--max-age", "1", "--json"], answer(2))).resolves.toMatchObject({ code: 1, out: `${JSON.stringify({ status: "busy", current: 9000, hours: 2 }, null, 2)}\n` });
    const text = await start(["--refresh", "9000,9001"], answer(2));
    expect(text.out + text.err).toContain("the result is fresh, and the current template is 9000");
  });

  it("reads the caches from a file, and gives the result of each cache with the code 0", async () => {
    const caches = { format: "template-caches/1", images: ["postgres:18", "redis:8"] };
    const answer = (argv: Argv): CommandResult => {
      if (argv[0] === "qm" && argv[1] === "status") return { code: 2, stdout: "", stderr: "no VM" };
      if (argv[0] === "pvesm" && argv[1] === "path") return { code: 0, stdout: "/snippets/x.yaml\n", stderr: "" };
      if (argv[0] === "sha512sum") return { code: 0, stdout: `${TEMPLATE_DOWNLOADS.image.digest}  x\n`, stderr: "" };
      if (argv[1] !== "guest" || argv[2] !== "exec") return { code: 0, stdout: "", stderr: "" };
      const [command, first] = argv.slice(argv.indexOf("--") + 1);
      const digest = command === "sha256sum" ? TEMPLATE_DOWNLOADS.runner.digest : TEMPLATE_DOWNLOADS.package.digest;
      const code = argv.at(-1) === "redis:8" ? 1 : 0;
      return { code: 0, stdout: JSON.stringify({ exited: 1, exitcode: code, "out-data": command === "runuser" ? TEMPLATE_DOWNLOADS.runner.version : first === undefined ? "" : `${digest}  x`, "err-data": code === 0 ? "" : "toomanyrequests" }), stderr: "" };
    };
    const json = await start(["--caches", "caches.json", "--json"], answer, { "caches.json": JSON.stringify(caches) });
    expect(json.err).toBe("");
    expect(json).toMatchObject({ code: 0 });
    expect(JSON.parse(json.out)).toMatchObject({ status: "built", caches: [{ kind: "image", name: "postgres:18", filled: true }, { kind: "image", name: "redis:8", filled: false }] });
    const text = await start(["--caches", "caches.json"], answer, { "caches.json": JSON.stringify(caches) });
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/FAIL.*redis:8.*toomanyrequests/);
  });

  it("refuses a file of the caches that is not there or not valid, before a command on the node", async () => {
    for (const files of [{}, { "caches.json": "{" }, { "caches.json": "{}" }, { "caches.json": JSON.stringify({ format: "template-caches/1", images: ["--privileged"] }) }]) {
      const result = await start(["--caches", "caches.json"], undefined, files);
      expect(result.code).toBe(2);
      expect(result.err).not.toBe("");
      expect(result.destinations).toEqual([]);
    }
  });

  it("gives the code 1 and the reason when the build fails", async () => {
    const result = await start([], () => ({ code: 1, stdout: "", stderr: "qm: command not found" }));
    expect(result.code).toBe(1);
    expect(result.err).toContain("qm: command not found");
  });

  it("gives the code 1 when the template to check is not there", async () => {
    const result = await start(["--smoke"], () => ({ code: 2, stdout: "", stderr: "no VM" }));
    expect(result.code).toBe(1);
    expect(result.err).toContain("The VM 9000 is not a template");
  });
});
