#!/usr/bin/env node
// The program that builds the template of the one-job machines on a node of Proxmox VE, or checks a clone of it.
// It starts on the node as root, or on another computer with --ssh. --help tells the options.
import { readFile } from "node:fs/promises";
import { createPrinter } from "@mark1russell7/text/print";
import { templateCommand } from "./template-command.ts";
import { templateHost } from "./template-host.ts";

const printer = createPrinter({ out: process.stdout, err: process.stderr });
const progress = createPrinter({ out: process.stderr });
process.exitCode = await templateCommand(process.argv.slice(2), {
  printer,
  host: (ssh) => templateHost({ ...(ssh === undefined ? {} : { ssh }), log: (line) => progress.status("info", line) }),
  readText: (file) => readFile(file, "utf8"),
});
