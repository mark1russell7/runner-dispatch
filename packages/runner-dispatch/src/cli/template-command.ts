import { parseArgs } from "node:util";
import type { Printer } from "@mark1russell7/text/print";
import { buildTemplate, smokeTemplate, TEMPLATE_DEFAULTS, templateOptionProblems, userData } from "../template.ts";
import type { TemplateHost, TemplateOptions } from "../template.ts";

/** This constant is the help text of the command. */
export const TEMPLATE_HELP = `runner-dispatch-build-template: build the template of the one-job machines on a node of Proxmox VE.

Usage:
  runner-dispatch-build-template [options]           build the template (no change when it is there)
  runner-dispatch-build-template --smoke [options]   start a clone of the template, check it, and remove it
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
  --clone <id>          with --smoke, the VMID of the clone (default the next free VMID)
  --json                write the result as JSON
  -h, --help            write this text

Exit codes: 0 for a pass, 1 for a failure, 2 for wrong arguments.`;

/** This record has the inputs of the command. */
export interface TemplateCommandIo {
  /** This field is the printer of the output. */
  readonly printer: Printer;
  /** This field gives the node, from the ssh destination or none. */
  readonly host: (ssh: string | undefined) => TemplateHost;
}

/** This function reads an integer option. A text that is not an integer gives NaN, and the check of the options tells it. */
function integer(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  return /^\d+$/.test(text) ? Number(text) : Number.NaN;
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
  };
  const clone = values.clone === undefined ? undefined : integer(values.clone, 0);
  const problems = templateOptionProblems(options);
  if (clone !== undefined && (values.smoke !== true || !Number.isSafeInteger(clone) || clone < 100 || clone === options.vmid)) {
    problems.push("The option --clone needs --smoke and a VMID that is not the VMID of the template.");
  }
  if (problems.length > 0) {
    for (const problem of problems) printer.status("fail", problem);
    return 2;
  }
  let host: TemplateHost;
  try {
    host = io.host(values.ssh);
  } catch (error) {
    printer.error(error, "wrong arguments");
    return 2;
  }
  try {
    if (values.smoke === true) {
      const report = await smokeTemplate(host, { options, ...(clone === undefined ? {} : { clone }) });
      if (values.json === true) printer.json(report);
      else {
        printer.table(
          report.results.map((result) => [result.pass ? "PASS" : "FAIL", result.name, result.detail]),
          { head: ["", `checks of the clone ${report.clone}`, "result"] },
        );
        printer.status(report.pass ? "ok" : "fail", `${report.results.filter((result) => result.pass).length} of ${report.results.length} checks passed`);
      }
      return report.pass ? 0 : 1;
    }
    const result = await buildTemplate(host, { options });
    if (values.json === true) printer.json(result);
    else printer.status("ok", result.status === "built" ? `the template ${result.vmid} is built (runner ${result.runnerVersion ?? "?"})` : `the template ${result.vmid} is there`);
    return 0;
  } catch (error) {
    printer.error(error, values.smoke === true ? "the check of a clone" : "the build");
    return 1;
  }
}
