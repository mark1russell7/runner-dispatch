import { parseArgs } from "node:util";
import type { Printer } from "@mark1russell7/text/print";
import { buildTemplate, parseTemplateCaches, REFRESH_HOURS, refreshTemplate, smokeTemplate, TEMPLATE_DEFAULTS, templateOptionProblems, userData } from "../template.ts";
import type { CacheResult, SmokeReport, TemplateCaches, TemplateHost, TemplateOptions } from "../template.ts";

/** This constant is the help text of the command. */
export const TEMPLATE_HELP = `runner-dispatch-build-template: build the template of the one-job machines on a node of Proxmox VE.

Usage:
  runner-dispatch-build-template [options]           build the template (no change when it is there)
  runner-dispatch-build-template --smoke [options]   start a clone of the template, check it, and remove it
  runner-dispatch-build-template --refresh <id>,<id> [options]
                                                     build the older of two templates again, check it, and make it the current one
  runner-dispatch-build-template --print-user-data   write the cloud-init file of the build boot

Options:
  --ssh <destination>   the node through ssh, for example root@pve1 (the default is this computer)
  --vmid <id>           the id of the template (default ${TEMPLATE_DEFAULTS.vmid})
  --name <name>         the name of the template (default ${TEMPLATE_DEFAULTS.name})
  --storage <name>      the storage of the disk (default ${TEMPLATE_DEFAULTS.storage})
  --snippets <name>     the storage of the cloud-init file (default ${TEMPLATE_DEFAULTS.snippets})
  --bridge <name>       the network bridge (default ${TEMPLATE_DEFAULTS.bridge})
  --disk-gb <size>      the size of the disk in GB (default ${TEMPLATE_DEFAULTS.diskGb})
  --work <folder>       the folder of the downloads on the node (default ${TEMPLATE_DEFAULTS.work})
  --pool <name>         the pool of the template (default none), and not the pool of the machines
  --caches <file>       the caches of the template, as JSON of the format template-caches/1 (default no cache)
  --max-age <hours>     with --refresh, a younger current template stays (default ${REFRESH_HOURS})
  --clone <id>          with --smoke or --refresh, the VMID of the clone (default the next free VMID)
  --json                write the result as JSON
  -h, --help            write this text

Exit codes: 0 for a pass, 1 for a failure, 2 for wrong arguments.`;

/** This record has the inputs of the command. */
export interface TemplateCommandIo {
  /** This field is the printer of the output. */
  readonly printer: Printer;
  /** This field gives the node, from the ssh destination or none. */
  readonly host: (ssh: string | undefined) => TemplateHost;
  /** This function gives the text of a file on this computer. */
  readonly readText: (file: string) => Promise<string>;
}

/** This function reads an integer option. A text that is not an integer gives NaN, and the check of the options tells it. */
function integer(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  return /^\d+$/.test(text) ? Number(text) : Number.NaN;
}

/** This function writes the result of each cache. A cache that is not filled does not fail the build, thus this table tells it. */
function printCaches(printer: Printer, caches: readonly CacheResult[]): void {
  printer.table(
    caches.map((cache) => [cache.filled ? "PASS" : "FAIL", cache.kind, cache.name, `${Math.round(cache.seconds)} s`, cache.problem ?? ""]),
    { head: ["", "cache", "name", "time", "problem"] },
  );
}

/** This function reads the file of the caches. It throws when the file is not JSON or not valid. */
async function readCaches(io: TemplateCommandIo, file: string): Promise<TemplateCaches> {
  const reading = parseTemplateCaches(JSON.parse(await io.readText(file)));
  if (!reading.ok) throw new RangeError(`The file ${file} is not valid. ${reading.problems.join(" ")}`);
  return reading.caches;
}

/** This function writes the result of each check of a clone, and the count of the passes. */
function printChecks(printer: Printer, report: SmokeReport): void {
  printer.table(
    report.results.map((result) => [result.pass ? "PASS" : "FAIL", result.name, result.detail]),
    { head: ["", `checks of the clone ${report.clone}`, "result"] },
  );
  printer.status(report.pass ? "ok" : "fail", `${report.results.filter((result) => result.pass).length} of ${report.results.length} checks passed`);
}

/**
 * This function starts the command with its arguments, and gives its exit code.
 *
 * @param args - The arguments, with no program name
 * @param io - The printer and the node
 * @returns The exit code: 0 for a pass, 1 for a failure, 2 for wrong arguments
 */
export async function templateCommand(args: readonly string[], io: TemplateCommandIo): Promise<number> {
  const { printer } = io;
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        smoke: { type: "boolean" },
        "print-user-data": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        ssh: { type: "string" },
        vmid: { type: "string" },
        name: { type: "string" },
        storage: { type: "string" },
        snippets: { type: "string" },
        bridge: { type: "string" },
        "disk-gb": { type: "string" },
        work: { type: "string" },
        clone: { type: "string" },
        pool: { type: "string" },
        refresh: { type: "string" },
        "max-age": { type: "string" },
        caches: { type: "string" },
      },
    }));
  } catch (error) {
    printer.error(error, "wrong arguments");
    printer.line("Write --help for the usage.");
    return 2;
  }
  if (values.help === true) {
    printer.line(TEMPLATE_HELP);
    return 0;
  }
  if (values["print-user-data"] === true) {
    printer.line(userData().trimEnd());
    return 0;
  }
  const options: TemplateOptions = {
    vmid: integer(values.vmid, TEMPLATE_DEFAULTS.vmid),
    name: values.name ?? TEMPLATE_DEFAULTS.name,
    storage: values.storage ?? TEMPLATE_DEFAULTS.storage,
    snippets: values.snippets ?? TEMPLATE_DEFAULTS.snippets,
    bridge: values.bridge ?? TEMPLATE_DEFAULTS.bridge,
    diskGb: integer(values["disk-gb"], TEMPLATE_DEFAULTS.diskGb),
    work: values.work ?? TEMPLATE_DEFAULTS.work,
    ...(values.pool === undefined ? {} : { pool: values.pool }),
  };
  const clone = values.clone === undefined ? undefined : integer(values.clone, 0);
  const problems = templateOptionProblems(options);
  const slots = values.refresh === undefined ? undefined : values.refresh.split(",").map((text) => integer(text, Number.NaN));
  const [first, second] = slots ?? [];
  if (slots !== undefined && (slots.length !== 2 || first === second || slots.some((vmid) => !Number.isSafeInteger(vmid) || vmid < 100))) {
    problems.push("The option --refresh needs two different VMIDs with a comma, for example 9000,9001.");
  }
  if (slots !== undefined && (values.smoke === true || values.vmid !== undefined)) problems.push("The option --refresh does not go with --smoke or --vmid.");
  const hours = integer(values["max-age"], REFRESH_HOURS);
  if (values["max-age"] !== undefined && (slots === undefined || !Number.isSafeInteger(hours))) problems.push("The option --max-age needs --refresh and a whole number of hours.");
  const taken = slots ?? [options.vmid];
  if (clone !== undefined && ((values.smoke !== true && slots === undefined) || !Number.isSafeInteger(clone) || clone < 100 || taken.includes(clone))) {
    problems.push("The option --clone needs --smoke or --refresh, and a VMID that is not the VMID of a template.");
  }
  if (problems.length > 0) {
    for (const problem of problems) printer.status("fail", problem);
    return 2;
  }
  let host: TemplateHost;
  let own: { readonly caches?: TemplateCaches } = {};
  try {
    if (values.caches !== undefined) own = { caches: await readCaches(io, values.caches) };
    host = io.host(values.ssh);
  } catch (error) {
    printer.error(error, "wrong arguments");
    return 2;
  }
  try {
    if (first !== undefined && second !== undefined) {
      const report = await refreshTemplate(host, { slots: [first, second], options, hours, ...own, ...(clone === undefined ? {} : { clone }) });
      const good = report.status === "fresh" || report.status === "rebuilt";
      if (values.json === true) printer.json(report);
      else {
        if (report.caches !== undefined) printCaches(printer, report.caches);
        if (report.checks !== undefined) printChecks(printer, report.checks);
        printer.status(good ? "ok" : "fail", `the result is ${report.status}, and the current template is ${report.current ?? "none"}`);
      }
      return good ? 0 : 1;
    }
    if (values.smoke === true) {
      const report = await smokeTemplate(host, { options, ...own, ...(clone === undefined ? {} : { clone }) });
      if (values.json === true) printer.json(report);
      else printChecks(printer, report);
      return report.pass ? 0 : 1;
    }
    const result = await buildTemplate(host, { options, ...own });
    if (values.json === true) {
      printer.json(result);
      return 0;
    }
    if (result.caches !== undefined) printCaches(printer, result.caches);
    printer.status("ok", result.status === "built" ? `the template ${result.vmid} is built (runner ${result.runnerVersion ?? "?"})` : `the template ${result.vmid} is there`);
    return 0;
  } catch (error) {
    printer.error(error, slots !== undefined ? "the refresh" : values.smoke === true ? "the check of a clone" : "the build");
    return 1;
  }
}
