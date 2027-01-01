#!/usr/bin/env node
/**
 * The entry of the command `runner-dispatch-drill`. It gives the arguments and the parts of Node.js to `drillMain`.
 * The command trusts the certificate of its node through `NODE_EXTRA_CA_CERTS=/etc/pve/pve-root-ca.pem`.
 */
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { hostname, release, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand } from "@procedures/shell/command";
import { nodeIo } from "./cli.ts";
import { drillMain } from "./drill-cli.ts";
import { holdWhile } from "./hold.ts";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
const { signal } = controller;
process.exitCode = await holdWhile(async () =>
  drillMain(
    process.argv.slice(2),
    { ...nodeIo(), writeText: (path, content) => writeFile(path, content, "utf8") },
    {
      facts: { release: release(), folder: await mkdtemp(join(tmpdir(), "drill-")) },
      node: hostname().split(".")[0] ?? "",
      ports: {
        run: runCommand,
        list: (folder) => readdir(folder),
        folder: async (path) => void (await mkdir(path, { recursive: true })),
        write: async ({ path, content, mode }) => {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, content, { mode });
        },
        signal,
      },
      now: () => performance.now(),
      wait: (milliseconds) => delay(milliseconds, undefined, { signal }),
    },
  ),
);
