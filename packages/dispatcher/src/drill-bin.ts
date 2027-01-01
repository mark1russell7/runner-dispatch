#!/usr/bin/env node
/**
 * The entry of the command `runner-dispatch-drill`. It gives the arguments and the parts of Node.js to `drillMain`.
 * With `OTEL_EXPORTER_OTLP_ENDPOINT`, it sends the spans, the metrics and the log records over OTLP, as the service does.
 * The command trusts the certificate of its node through `NODE_EXTRA_CA_CERTS=/etc/pve/pve-root-ca.pem`.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, release, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand } from "@procedures/shell/command";
import { startNodeContext } from "@mark1russell7/otel-ts/node/context";
import { nodeIo } from "./cli.ts";
import { drillMain } from "./drill-cli.ts";
import { holdWhile } from "./hold.ts";
import { telemetryEnvironment } from "./program.ts";

/** This function starts the one OpenTelemetry context of the process. It loads the exporters only with an endpoint. */
const startTelemetry = async (): Promise<{ shutdown(): Promise<void> }> => {
  const env = { ...telemetryEnvironment(process.env) };
  const exporting = env["OTEL_EXPORTER_OTLP_ENDPOINT"] ? await import("@mark1russell7/otel-ts/node/export") : undefined;
  await exporting?.preloadOtlpExporters(env);
  const meterProvider = exporting?.exportMeterProvider({ env });
  const loggerProvider = exporting?.exportLoggerProvider({ env });
  return startNodeContext({
    serviceName: "runner-dispatch-drill",
    env,
    spanProcessors: exporting?.exportSpanProcessors({ env }) ?? [],
    ...(meterProvider === undefined ? {} : { meterProvider }),
    ...(loggerProvider === undefined ? {} : { loggerProvider }),
  });
};

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
const { signal } = controller;
process.exitCode = await holdWhile(async () => {
  const telemetry = await startTelemetry();
  const folder = await mkdtemp(join(tmpdir(), "drill-"));
  try {
    return await drillMain(
      process.argv.slice(2),
      { ...nodeIo(), writeText: (path, content) => writeFile(path, content, "utf8") },
      {
        facts: { release: release(), folder },
        node: hostname().split(".")[0] ?? "",
        ports: {
          run: runCommand,
          list: (path) => readdir(path),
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
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
    await telemetry.shutdown();
  }
});
