/**
 * The drill of the Proxmox provider on a real Proxmox VE. It takes one machine through its life, and then it stops the API in the middle of a request.
 *
 * - The first cell makes a machine, waits until it operates, and removes it.
 * - Each other cell stops the API in the middle of one request: the clone, the start or the delete. The provider gets no reply to that request.
 * - The API starts again after some passes. Then the cell removes each machine that the provider shows, as the dispatcher does.
 * - A cell is good only when no VM stays behind. The VMIDs come from the node itself, and not from the provider.
 * - A cell with a fault is good only when the node started the task of the cut request before the API started again. The task list of the node tells it.
 *
 * The record `proxmox-drill/1` has no token. The drill stops the API of its node, thus only a node with no other work can have it.
 */
import { createProxmoxProvider } from "@mark1russell7/runner-dispatch/proxmox";
import { createProxmoxClient, type ProxmoxExchange, type ProxmoxTransport } from "@mark1russell7/runner-dispatch/proxmox-client";
import type { ProviderMachine } from "@mark1russell7/runner-dispatch";
import { ATTR_ERROR_TYPE } from "@mark1russell7/otel-ts/semconv";
import { runInLinkedSpan } from "@mark1russell7/otel-ts/spans";
import { errorMessage } from "@mark1russell7/text";
import { metrics, SpanStatusCode, trace } from "@opentelemetry/api";
import { METER_NAME, type DispatchMeter } from "./telemetry.ts";

/** This constant is the format of the record of a drill. */
export const DRILL_FORMAT = "proxmox-drill/1";

/** This constant is the name of the span of one cell. */
export const DRILL_SPAN = "runner_dispatch.drill.cell";

/** This constant is the name of the histogram of the time of one cell. */
export const DRILL_METRIC = "runner_dispatch.drill.cell.duration";

/** This type is the request that a cell cuts. */
export type DrillCut = "clone" | "start" | "delete";

/** This list has the request of each cell with a fault. */
export const DRILL_CUTS: readonly DrillCut[] = Object.freeze(["clone", "start", "delete"] as const);

/** This constant is the count of the passes with no API after a cut. */
export const DOWN_PASSES = 3;

/** This constant is the time from the send of a request to the stop of the API, in milliseconds. Thus the request reaches the API before the stop. */
export const CUT_DELAY_MS = 50;

/** This record has the time limits of one cell, in milliseconds. */
export interface DrillLimits {
  /** This field is the time that a machine gets to operate. */
  readonly operate: number;
  /** This field is the time that the removal gets. */
  readonly remove: number;
  /** This field is the time with no VM that ends a cell. A request that the node still does can make a VM late. */
  readonly quiet: number;
  /** This field is the time between two passes. */
  readonly poll: number;
}

/** This constant has the default limits. A machine in the emulation of QEMU boots slowly. */
export const DRILL_LIMITS: DrillLimits = Object.freeze({ operate: 300_000, remove: 120_000, quiet: 10_000, poll: 1_000 });

/** This record has the settings of a drill. */
export interface DrillSettings {
  /** This field is the base URL of Proxmox VE. */
  readonly url: string;
  /** This field is the pool of the machines. */
  readonly pool: string;
  /** This field is the node of the template. */
  readonly node: string;
  /** This field is the VMID of the template. */
  readonly template: number;
  readonly limits: DrillLimits;
}

/** This record has the ports of a drill. */
export interface DrillPorts {
  /** This field is the API token. No part of the record has it. */
  readonly token: string;
  /** This function sends one exchange to Proxmox VE. */
  readonly transport: ProxmoxTransport<AbortSignal>;
  /** This field stops the API, and starts it again. Each method ends when the API changed its state. */
  readonly server: { stop(): Promise<void>; start(): Promise<void> };
  /** This function gives the VMID of each VM and each template of the node. It does not use the API. */
  readonly vmids: () => Promise<readonly number[]>;
  /** This function gives the id (UPID) of each task that the node started. It does not use the API. */
  readonly tasks: () => Promise<readonly string[]>;
  /** This function gives a time in milliseconds. */
  readonly now: () => number;
  /** This function waits for a time in milliseconds. */
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly signal: AbortSignal;
}

/** This record is the result of one cell. */
export interface DrillCell {
  /** This field is the request that the cell cut, or `null` for the cell with no fault. */
  readonly cut: DrillCut | null;
  /** This field is `true` when the cell did its work and no VM stayed behind. */
  readonly ok: boolean;
  /** This field is `false` when an error ended the cell. The drill then does no more cells. */
  readonly ended: boolean;
  /** This field is the time from the request to an operating machine, in milliseconds, or `null`. */
  readonly operatingMs: number | null;
  /** This field is the time of the removal, in milliseconds, or `null` when a VM stayed behind. */
  readonly removedMs: number | null;
  /** This field is `true` when the API stopped in the middle of the request. */
  readonly stopped: boolean;
  /** This field is `true` when the node started the task of the cut request while the API was down or stopped. */
  readonly reached: boolean;
  /** This field is `true` when the node sent a reply before the API stopped. The provider did not get that reply. */
  readonly replied: boolean;
  /** This list has the VMID of each VM that the cell made, as the node shows them. */
  readonly seen: readonly number[];
  /** This list has the VMID of each VM that stayed behind. */
  readonly left: readonly number[];
  /** This list has each problem of the provider, one time each. */
  readonly problems: readonly string[];
}

/** This record is the result of a drill. */
export interface DrillRecord {
  readonly format: typeof DRILL_FORMAT;
  readonly ok: boolean;
  readonly cells: readonly DrillCell[];
}

/** This table tells which exchange is the request of a cut. */
const CUT_EXCHANGES: Readonly<Record<DrillCut, (method: string, path: string) => boolean>> = {
  clone: (method, path) => method === "POST" && path.endsWith("/clone"),
  start: (method, path) => method === "POST" && path.endsWith("/status/start"),
  delete: (method, path) => method === "DELETE" && /\/qemu\/\d+$/.test(path),
};

/** This table has the kind of the task of each cut request, as the id of the task has it. */
const CUT_TASKS: Readonly<Record<DrillCut, string>> = { clone: "qmclone", start: "qmstart", delete: "qmdestroy" };

/** This record is a transport that cuts one request, and the facts of its cut. */
interface CutTransport {
  readonly transport: ProxmoxTransport<AbortSignal>;
  /** This method tells if the stop of the API began. After a stop that fails, the API can also be down. */
  began(): boolean;
  /** This method gives the count of the tasks of the kind of the cut that the node started after the cut. */
  newTasks(): Promise<number>;
  /** This method gives the facts of the cut, or `null` before the cut. */
  facts(): { readonly replied: boolean } | null;
}

/** This function makes a transport that stops the API in the middle of the first request of a cut. The caller does not get the reply. */
function cutTransport(cut: DrillCut | null, { transport: inner, server, tasks, wait }: DrillPorts): CutTransport {
  let armed = cut !== null;
  let began = false;
  let old = 0;
  const count = async (): Promise<number> => (cut === null ? 0 : (await tasks()).filter((task) => task.split(":").includes(CUT_TASKS[cut])).length);
  let facts: { readonly replied: boolean } | null = null;
  return {
    began: () => began,
    newTasks: async () => (await count()) - old,
    facts: () => facts,
    transport: async (exchange: ProxmoxExchange, signal) => {
      if (!armed || cut === null || !CUT_EXCHANGES[cut](exchange.method, new URL(exchange.url).pathname)) return inner(exchange, signal);
      armed = false;
      old = await count();
      began = true;
      const reply = inner(exchange, signal).then(
        () => true,
        () => false,
      );
      await wait(CUT_DELAY_MS);
      await server.stop();
      facts = { replied: await reply };
      throw new Error("The API stopped in the middle of the request.");
    },
  };
}

/** This function does one cell of a drill. */
async function drillCell(cut: DrillCut | null, settings: DrillSettings, ports: DrillPorts): Promise<DrillCell> {
  const { limits } = settings;
  const { signal } = ports;
  const before = new Set(await ports.vmids());
  const problems = new Set<string>();
  const cutter = cutTransport(cut, ports);
  const provider = createProxmoxProvider<AbortSignal>({
    api: createProxmoxClient({ url: settings.url, token: ports.token, transport: cutter.transport }),
    pool: settings.pool,
    sizes: { small: { node: settings.node, template: settings.template } },
    problem: (text) => problems.add(text),
  });
  let down = 0;
  let back = false;
  let reached = false;
  const attempt = async <T>(work: () => Promise<T>): Promise<T | null> => {
    try {
      return await work();
    } catch (error) {
      problems.add(errorMessage(error));
      return null;
    }
  };
  /** This function does one pass: it starts a stopped API after some passes, and it reads the machines. */
  const pass = async (): Promise<readonly ProviderMachine[] | null> => {
    if (cutter.began() && !back) {
      // Only a task from before the new start of the API counts. Later, the provider can send the request again.
      reached ||= (await cutter.newTasks()) > 0;
      if (down >= DOWN_PASSES) {
        await ports.server.start();
        back = true;
      }
      down += 1;
    }
    return attempt(() => provider.machines(signal));
  };

  const run = { repository: "octo/app", runId: 1, runAttempt: 1 };
  const machine = { ...run, name: `rd-drill-${cut ?? "life"}`, size: "small" };
  const check = { rules: { repositories: [run.repository], events: ["push"], actors: ["octo"] }, run };
  const asked = ports.now();
  let operatingMs: number | null = null;
  let removedMs: number | null = null;
  let left: readonly number[] = [];
  const seen = new Set<number>();
  let ended = true;
  /** This function reads the VMs of the cell from the node. */
  const look = async (): Promise<void> => {
    left = (await ports.vmids()).filter((vmid) => !before.has(vmid));
    for (const vmid of left) seen.add(vmid);
  };
  try {
    const made = await attempt(async () => {
      await provider.make({ machine, configuration: "drill", check }, signal);
      return true;
    });
    while (made === true && ports.now() - asked < limits.operate) {
      const machines = await pass();
      await look();
      const status = machines?.find((each) => each.machine.name === machine.name)?.status;
      if (status === "operating") operatingMs = ports.now() - asked;
      // A list with no machine, or with a stopped machine, does not change any more. A pass with no API tells nothing.
      if (machines !== null && status !== "making") break;
      await ports.wait(limits.poll);
    }
    const removal = ports.now();
    let empty: number | null = null;
    while (ports.now() - removal < limits.remove) {
      const machines = await pass();
      for (const each of machines ?? []) await attempt(() => provider.destroy(each.machine.name, signal));
      await look();
      const settled = machines?.length === 0 && left.length === 0 && (cut === null || back);
      empty = settled ? (empty ?? ports.now()) : null;
      if (empty !== null && ports.now() - empty >= limits.quiet) {
        removedMs = empty - removal;
        break;
      }
      await ports.wait(limits.poll);
    }
  } catch (error) {
    ended = false;
    problems.add(errorMessage(error));
  }
  if (cutter.began() && !back) {
    // The node needs its API again, also after a cell with an error.
    await attempt(() => ports.server.start());
  }
  const facts = cutter.facts();
  const needsLife = cut === null || cut === "delete";
  const worked = (!needsLife || operatingMs !== null) && (cut === null || (facts !== null && reached));
  return { cut, ok: ended && worked && removedMs !== null, ended, operatingMs, removedMs, stopped: facts !== null, reached, replied: facts?.replied ?? false, seen: [...seen], left, problems: [...problems] };
}

/** This function does one cell. It writes the result on the active span and the time in the histogram. */
async function tracedCell(cut: DrillCut | null, settings: DrillSettings, ports: DrillPorts, duration: ReturnType<DispatchMeter["createHistogram"]>): Promise<DrillCell> {
  const span = trace.getActiveSpan();
  const from = ports.now();
  const cell = await drillCell(cut, settings, ports);
  duration.record((ports.now() - from) / 1_000, { "runner_dispatch.drill.cut": cut ?? "none", "runner_dispatch.drill.ok": cell.ok });
  span?.setAttributes({ "runner_dispatch.drill.cut": cut ?? "none", "runner_dispatch.drill.ok": cell.ok, "runner_dispatch.drill.left": cell.left.length });
  if (!cell.ok) {
    span?.setAttribute(ATTR_ERROR_TYPE, cell.left.length > 0 ? "machine-left" : "cell-not-done");
    span?.setStatus({ code: SpanStatusCode.ERROR, message: `VMs that stayed behind: ${String(cell.left.length)}.` });
  }
  return cell;
}

/**
 * This function does a drill: the life of one machine, and then one cell for each cut. Each cell has a provider with an empty memory and a span.
 *
 * @param settings - The URL, the pool, the node, the template and the limits
 * @param ports - The token, the transport, the control of the API, the VMIDs of the node and the time
 * @param meter - The meter. The default is the meter of the one OpenTelemetry context of the process.
 * @returns The record of the drill
 */
export async function drillProvider(settings: DrillSettings, ports: DrillPorts, meter: DispatchMeter = metrics.getMeter(METER_NAME)): Promise<DrillRecord> {
  const duration = meter.createHistogram(DRILL_METRIC, {
    description: "The time of one cell of a drill of the provider, by the cut request and the result.",
    unit: "s",
    advice: { explicitBucketBoundaries: [5, 10, 20, 30, 60, 120, 240, 480] },
  });
  const cells: DrillCell[] = [];
  for (const cut of [null, ...DRILL_CUTS]) {
    const cell = await runInLinkedSpan(DRILL_SPAN, [], () => tracedCell(cut, settings, ports, duration), { tracer: trace.getTracer(METER_NAME) });
    cells.push(cell);
    if (!cell.ended) break;
  }
  return { format: DRILL_FORMAT, ok: cells.length === DRILL_CUTS.length + 1 && cells.every((cell) => cell.ok), cells };
}
